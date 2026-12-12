//! Test-time query checker: verifies every registered `QueryCheck` against a
//! migrated schema through SQLite's own statement metadata:
//!
//! - [`check_module`]: the SQL prepares, declared param names equal the bound
//!   params, no positional `?`, and every expected column is in the result.
//! - [`check_manifests`]: a write to a freshness table sets its freshness column.
//! - [`check_nullability`]: a column with a nullable source, an expression
//!   source, or a source on the optional side of a `LEFT JOIN` must be `Option`
//!   or carry `#[nullable(...)]`.
//! - [`check_query_plans`]: no full scan of a guarded cache table unless the
//!   query is allowlisted.
//! - [`check_insert_datetime_columns`]: every `INSERT` lists all `DATETIME`
//!   columns of its table, so none falls back to a DDL default.

use crate::registry::{QueryCheck, QueryClass};
use rusqlite::Connection;
use rusqlite::hooks::{AuthAction, AuthContext, Authorization};
use std::sync::{Arc, Mutex};

/// Checks the structural properties of every query in `queries` against
/// `conn`'s schema. Returns one message per problem; empty means all passed.
pub fn check_module(conn: &Connection, queries: &[QueryCheck]) -> Vec<String> {
    let mut violations = Vec::new();
    for q in queries {
        // Leading whitespace must be ASCII: `is_write_sql`, which picks the
        // pool, skips only ASCII whitespace and treats anything else as a
        // write.
        // CENSUS-RULE: checker.sql-ascii-leading
        let ascii_trimmed = q.sql.trim_start_matches([' ', '\t', '\n', '\r']);
        if ascii_trimmed.len() != q.sql.trim_start().len() {
            violations.push(format!(
                "{}: SQL has leading non-ASCII whitespace — the const classifier cannot skip it",
                q.name
            ));
        }
        // Syntax, tables, columns and params must exist.
        // CENSUS-RULE: checker.prepare
        let st = match conn.prepare(q.sql) {
            Ok(st) => st,
            Err(e) => {
                violations.push(format!("{}: does not prepare: {e}", q.name));
                continue;
            }
        };
        // The declared params must equal the named params SQLite binds.
        let count = st.parameter_count();
        let mut actual: Vec<&str> = Vec::new();
        for i in 1..=count {
            if let Some(name) = st.parameter_name(i) {
                actual.push(name);
            }
        }
        for p in q.params {
            // CENSUS-RULE: checker.declared-param-present
            if !actual.iter().any(|a| a == p) {
                violations.push(format!("{}: declared param {p} not present in SQL", q.name));
            }
        }
        for a in &actual {
            // CENSUS-RULE: checker.undeclared-param
            if !q.params.iter().any(|p| p == a) {
                violations.push(format!(
                    "{}: SQL param {a} is not declared in the registry",
                    q.name
                ));
            }
        }
        // Every param must be named. String literals are skipped so a `?` in
        // text is not a placeholder. The generated wrappers bind by name, so a
        // positional slot would stay unbound and read as NULL.
        // CENSUS-RULE: checker.positional-param
        if sql_has_positional_param(q.sql) {
            violations.push(format!("{}: query uses positional '?'", q.name));
        }
        // Result shape against COLUMNS metadata.
        if let Some(cols) = q.columns {
            let actual_cols: Vec<String> =
                st.column_names().iter().map(|s| s.to_string()).collect();
            for spec in cols {
                // CENSUS-RULE: checker.result-column-present
                if !actual_cols.iter().any(|a| a == spec.name) {
                    violations.push(format!(
                        "{}: column '{}' missing from result set {actual_cols:?}",
                        q.name, spec.name
                    ));
                }
            }
            // Duplicate result-column names, compared case-insensitively like
            // rusqlite: `FromRow` reads by name and gets the first match, so the
            // second column of an unaliased join (`id` on both sides) is unreachable.
            let mut seen: Vec<String> = Vec::new();
            for name in &actual_cols {
                let lower = name.to_ascii_lowercase();
                // CENSUS-RULE: checker.duplicate-result-column
                if seen.contains(&lower) {
                    violations.push(format!(
                        "{}: result set has a duplicate column name '{name}' (columns: \
                         {actual_cols:?}) — FromRow's by-name lookup would silently bind \
                         the first (left) one; alias one side of the join distinctly",
                        q.name
                    ));
                } else {
                    seen.push(lower);
                }
            }
        }
    }
    violations
}

/// Replaces SQL `--` and `/* */` comments in `sql` with a single space (so
/// `foo--bar` does not merge into one token). Quote-aware with the same rules
/// as [`sql_tokens`]: markers inside `'...'`, `"..."`, `` `...` `` or `[...]`
/// are kept. Used by [`sql_tokens`] and [`sql_has_positional_param`].
fn strip_sql_comments(sql: &str) -> String {
    let mut out = String::with_capacity(sql.len());
    let mut chars = sql.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '\'' => {
                out.push(c);
                while let Some(n) = chars.next() {
                    out.push(n);
                    if n == '\'' {
                        if chars.peek() == Some(&'\'') {
                            out.push(chars.next().unwrap());
                        } else {
                            break;
                        }
                    }
                }
            }
            '"' | '`' | '[' => {
                let close = if c == '[' { ']' } else { c };
                out.push(c);
                for n in chars.by_ref() {
                    out.push(n);
                    if n == close {
                        break;
                    }
                }
            }
            '-' if chars.peek() == Some(&'-') => {
                chars.next(); // consume the second '-'
                for n in chars.by_ref() {
                    if n == '\n' {
                        break;
                    }
                }
                out.push(' ');
            }
            '/' if chars.peek() == Some(&'*') => {
                chars.next(); // consume the '*'
                let mut prev = '\0';
                for n in chars.by_ref() {
                    if prev == '*' && n == '/' {
                        break;
                    }
                    prev = n;
                }
                out.push(' ');
            }
            other => out.push(other),
        }
    }
    out
}

/// True when `sql` has a positional `?` outside string literals, quoted
/// identifiers and comments.
fn sql_has_positional_param(sql: &str) -> bool {
    #[derive(PartialEq)]
    enum State {
        Normal,
        Single,
        Double,
    }
    let sql = strip_sql_comments(sql);
    let mut state = State::Normal;
    let mut chars = sql.chars().peekable();
    while let Some(c) = chars.next() {
        match state {
            State::Normal => match c {
                '\'' => state = State::Single,
                '"' => state = State::Double,
                '?' => return true,
                _ => {}
            },
            State::Single => {
                if c == '\'' {
                    // A doubled '' is an escaped quote, not the end of the span.
                    if chars.peek() == Some(&'\'') {
                        chars.next();
                    } else {
                        state = State::Normal;
                    }
                }
            }
            State::Double => {
                if c == '"' {
                    if chars.peek() == Some(&'"') {
                        chars.next();
                    } else {
                        state = State::Normal;
                    }
                }
            }
        }
    }
    false
}

/// Tables whose freshness column must be set on every write that can update an
/// existing row; cache-expiry reads depend on it (the two modpack `updatedAt`
/// columns feed a 7-day freshness check).
pub const FRESHNESS: &[(&str, &str)] = &[
    ("VersionInfoCache", "lastUpdatedAt"),
    ("PartialVersionInfoCache", "lastUpdatedAt"),
    ("LwjglMetaCache", "lastUpdatedAt"),
    ("AssetsMetaCache", "lastUpdatedAt"),
    ("ModFileCache", "lastUpdatedAt"),
    ("ServerModFileCache", "lastUpdatedAt"),
    ("ModMetadata", "lastUpdatedAt"),
    ("FrontendPreference", "updatedAt"),
    ("CurseForgeModpackCache", "updatedAt"),
    ("ModrinthModpackCache", "updatedAt"),
];

/// The write actions a single statement performs, as reported by SQLite's
/// authorizer during preparation.
#[derive(Default)]
struct WriteManifest {
    /// `(table, column)` pairs the statement updates. Covers both plain
    /// `UPDATE ... SET` and the `DO UPDATE SET` branch of an upsert.
    updates: Vec<(String, String)>,
    /// Table names the statement inserts into.
    inserts: Vec<String>,
    /// Table names the statement deletes from.
    deletes: Vec<String>,
}

impl WriteManifest {
    /// True when the statement inserts, updates and deletes nothing.
    fn is_empty(&self) -> bool {
        self.updates.is_empty() && self.inserts.is_empty() && self.deletes.is_empty()
    }

    fn describe(&self) -> String {
        let mut parts: Vec<String> = Vec::new();
        for table in &self.inserts {
            parts.push(format!("INSERT into {table}"));
        }
        for table in &self.deletes {
            parts.push(format!("DELETE from {table}"));
        }
        for (table, column) in &self.updates {
            parts.push(format!("UPDATE {table}.{column}"));
        }
        parts.join(", ")
    }
}

/// Runs the authorizer over the preparation of `sql` to collect its writes.
/// Preparation errors are returned; [`check_module`] reports them.
fn build_manifest(conn: &Connection, sql: &str) -> rusqlite::Result<WriteManifest> {
    let collected = Arc::new(Mutex::new(WriteManifest::default()));
    let sink = collected.clone();
    conn.authorizer(Some(move |ctx: AuthContext<'_>| {
        if let Ok(mut m) = sink.lock() {
            match ctx.action {
                AuthAction::Update {
                    table_name,
                    column_name,
                } => {
                    m.updates
                        .push((table_name.to_string(), column_name.to_string()));
                }
                AuthAction::Insert { table_name } => {
                    m.inserts.push(table_name.to_string());
                }
                AuthAction::Delete { table_name } => {
                    m.deletes.push(table_name.to_string());
                }
                _ => {}
            }
        }
        Authorization::Allow
    }))?;
    let prepared = conn.prepare(sql);
    // Always detach the authorizer, even when preparation failed, so it never
    // leaks onto the shared connection.
    conn.authorizer(None::<fn(AuthContext<'_>) -> Authorization>)?;
    prepared?;
    let manifest = std::mem::take(&mut *collected.lock().expect("manifest mutex poisoned"));
    Ok(manifest)
}

/// Any statement that updates a freshness table (plain `UPDATE` or an upsert's
/// `DO UPDATE SET`) must set the table's freshness column. Reads the writes from
/// the authorizer, not the SQL text.
pub fn check_manifests(conn: &Connection, queries: &[QueryCheck]) -> Vec<String> {
    let mut violations = Vec::new();
    for q in queries {
        let manifest = match build_manifest(conn, q.sql) {
            Ok(m) => m,
            Err(_) => continue,
        };
        for (table, fresh_col) in FRESHNESS {
            let updated_cols: Vec<&str> = manifest
                .updates
                .iter()
                .filter(|(t, _)| t == table)
                .map(|(_, c)| c.as_str())
                .collect();
            // CENSUS-RULE: checker.freshness
            if !updated_cols.is_empty() && !updated_cols.iter().any(|c| c == fresh_col) {
                violations.push(format!(
                    "{}: writes {} but does not set freshness column '{}'",
                    q.name, table, fresh_col
                ));
            }
        }
    }
    violations
}

/// Every `Read`-class query must write nothing according to the authorizer.
/// `class` comes from the leading verb and routes the query to the read-only
/// pool, but a `WITH` can wrap a write (`WITH x AS (DELETE ... RETURNING *)
/// SELECT ...`). `Write`-class queries go to the writer either way, so they are
/// not checked.
pub fn check_classification(conn: &Connection, queries: &[QueryCheck]) -> Vec<String> {
    let mut violations = Vec::new();
    for q in queries {
        if q.class != QueryClass::Read {
            continue;
        }
        let manifest = match build_manifest(conn, q.sql) {
            Ok(m) => m,
            Err(_) => continue,
        };
        // CENSUS-RULE: checker.read-class-no-writes
        if !manifest.is_empty() {
            violations.push(format!(
                "{}: classified Read but the engine reports writes ({}) — the wrapper would route it to the read-only pool",
                q.name,
                manifest.describe()
            ));
        }
    }
    violations
}

/// Every query's [`QueryCheck::routes_write`] must equal `class == Write`.
///
/// `routes_write` records which `queries!` arm was used: only the
/// `usize`/`execute` arm goes to the writer, every row-returning arm goes to the
/// read-only pool. A write declared through a row-returning arm
/// (`UPDATE … RETURNING id -> i64`) has the right `class` but the wrong pool,
/// which [`check_classification`] cannot see.
pub fn check_pool_routing(queries: &[QueryCheck]) -> Vec<String> {
    let mut violations = Vec::new();
    for q in queries {
        let expected = q.class == QueryClass::Write;
        // CENSUS-RULE: checker.routing-matches-class
        if q.routes_write != expected {
            violations.push(format!(
                "{}: classified {:?} but routes_write is {} — a write declared through a \
                 row-returning arm routes to the read-only pool and fails every call \
                 (SQLITE_READONLY), while a read declared through the usize/execute arm \
                 routes to the writer needlessly",
                q.name, q.class, q.routes_write
            ));
        }
    }
    violations
}

/// Origin-based nullability lint, through `column_metadata`. A column must be
/// `Option` when its source is nullable or on the optional side of an
/// unambiguous `LEFT JOIN`; one with no origin must be `Option` or carry
/// `#[nullable(...)]`.
pub fn check_nullability(conn: &Connection, queries: &[QueryCheck]) -> Vec<String> {
    let mut violations = Vec::new();
    for q in queries {
        let cols = match q.columns {
            Some(c) => c,
            None => continue,
        };
        let st = match conn.prepare(q.sql) {
            Ok(st) => st,
            Err(_) => continue,
        };
        let left_join_tables = unambiguous_left_join_tables(q.sql);
        for spec in cols {
            // An explicit override is trusted.
            if spec.explicit_nullable {
                continue;
            }
            let idx = match st.column_index(spec.name) {
                Ok(i) => i,
                // A missing column is already reported by check_module.
                Err(_) => continue,
            };
            match st.column_metadata(idx) {
                Ok(Some((_, table_name, _, _, _, not_null, _, _))) => {
                    // CENSUS-RULE: checker.nullability-nullable-source
                    if !not_null && !spec.nullable {
                        violations.push(format!(
                            "{}: column '{}' maps a nullable source column but is declared non-null (use Option or #[nullable(true)])",
                            q.name, spec.name
                        ));
                    }
                    // CENSUS-RULE: checker.nullability-outer-join-widening
                    if !spec.nullable
                        && left_join_tables
                            .contains(&table_name.to_string_lossy().to_ascii_uppercase())
                    {
                        violations.push(format!(
                            "{}: column '{}' is sourced from '{}', which this query LEFT JOINs — \
                             an unmatched row makes it NULL regardless of that table's own \
                             NOT NULL constraint; declare it Option or add an explicit \
                             #[nullable(...)] override",
                            q.name,
                            spec.name,
                            table_name.to_string_lossy()
                        ));
                    }
                }
                Ok(None) => {
                    // CENSUS-RULE: checker.nullability-expression-origin
                    if !spec.nullable {
                        violations.push(format!(
                            "{}: column '{}' is a SQL expression with no resolvable origin; declare it Option or add an explicit #[nullable(...)] override",
                            q.name, spec.name
                        ));
                    }
                }
                Err(_) => {}
            }
        }
    }
    violations
}

/// Upper-cased table names this query names only once, by a
/// `LEFT [OUTER] JOIN`. Conservative: self-joins, `RIGHT`/`FULL` joins, joins
/// chained onto the joined table and derived tables are not recognised.
fn unambiguous_left_join_tables(sql: &str) -> std::collections::HashSet<String> {
    // Words that end a `FROM` clause's comma-separated table list. `JOIN` is
    // handled separately below.
    const FROM_LIST_TERMINATORS: &[&str] = &[
        "WHERE",
        "INNER",
        "LEFT",
        "RIGHT",
        "FULL",
        "CROSS",
        "NATURAL",
        "GROUP",
        "ORDER",
        "LIMIT",
        "HAVING",
        "UNION",
        "EXCEPT",
        "INTERSECT",
        "WINDOW",
        "SET",
        "VALUES",
        "RETURNING",
        ")",
        ";",
    ];

    let tokens = sql_tokens(sql);
    let mut occurrences: std::collections::HashMap<String, usize> =
        std::collections::HashMap::new();
    let mut seen_via_left_join: std::collections::HashSet<String> =
        std::collections::HashSet::new();
    let mut in_from_list = false;

    for (i, tok) in tokens.iter().enumerate() {
        let is_from = tok.eq_ignore_ascii_case("FROM");
        let is_join = tok.eq_ignore_ascii_case("JOIN");
        let is_from_list_comma = in_from_list && tok == ",";

        if is_join {
            in_from_list = false;
        } else if is_from {
            in_from_list = true;
        } else if in_from_list
            && FROM_LIST_TERMINATORS
                .iter()
                .any(|k| tok.eq_ignore_ascii_case(k))
        {
            in_from_list = false;
        }

        if !is_from && !is_join && !is_from_list_comma {
            continue;
        }
        // A `(` (derived table) or other non-identifier recorded here never
        // matches a schema table name later, so it is harmless.
        let Some(name) = tokens.get(i + 1) else {
            continue;
        };
        if !name
            .chars()
            .next()
            .is_some_and(|c| c.is_alphabetic() || c == '_')
        {
            continue;
        }
        let key = name.to_ascii_uppercase();
        *occurrences.entry(key.clone()).or_insert(0) += 1;

        if is_join {
            // Walk back over the join modifiers before this `JOIN` to see
            // whether `LEFT` (optionally followed by `OUTER`) introduced it.
            let mut j = i;
            let mut is_left = false;
            while j > 0 {
                let prev = &tokens[j - 1];
                if prev.eq_ignore_ascii_case("OUTER") {
                    j -= 1;
                    continue;
                }
                if prev.eq_ignore_ascii_case("LEFT") {
                    is_left = true;
                }
                break;
            }
            if is_left {
                seen_via_left_join.insert(key);
            }
        }
    }

    seen_via_left_join
        .into_iter()
        .filter(|name| occurrences.get(name) == Some(&1))
        .collect()
}

/// Hot cache tables that must never be full-scanned by a registered query: a
/// missing index here turns a per-key lookup into a table walk that grows with
/// the cache.
pub const SCAN_GUARDED_TABLES: &[&str] = &[
    "HTTPCache",
    "ModFileCache",
    "ServerModFileCache",
    "ModMetadata",
    "CurseForgeModCache",
    "ModrinthModCache",
    "LocalModImageCache",
    "CurseForgeModImageCache",
    "ModrinthModImageCache",
];

/// Registered queries whose full scan of a guarded table is intentional or
/// unavoidable on the frozen schema. Each entry is a query `name`.
pub const SCAN_ALLOWLIST: &[&str] = &[
    // Whole-cache collection uses a fixed number of set-based scans; the
    // metadataId indexes bound SQLite's implicit FK checks. The metadata_gc
    // tests time the whole transaction.
    "gc_local_images",
    "gc_cf_images",
    "gc_mr_images",
    "gc_mr_contexts",
    "gc_cf_cache",
    "gc_mr_cache",
    "gc_orphan_metadata_rows",
    // Dedup lookup on ModMetadata by `(sha512, murmur2)`; neither column is
    // indexed, and adding an index needs a migration.
    "find_metadata_by_hashes",
];

/// Fails any full scan (`SCAN <table>` without an index or primary key) of a
/// [`SCAN_GUARDED_TABLES`] table in a query's plan, unless the query is in
/// [`SCAN_ALLOWLIST`]. Parameters are bound to NULL; the plan's shape does not
/// depend on them.
pub fn check_query_plans(conn: &Connection, queries: &[QueryCheck]) -> Vec<String> {
    let mut violations = Vec::new();
    for q in queries {
        if SCAN_ALLOWLIST.contains(&q.name) {
            continue;
        }
        let eqp_sql = format!("EXPLAIN QUERY PLAN {}", q.sql);
        let mut st = match conn.prepare(&eqp_sql) {
            Ok(st) => st,
            // Preparation failures are reported by check_module.
            Err(_) => continue,
        };
        let count = st.parameter_count();
        let nulls: Vec<rusqlite::types::Value> = vec![rusqlite::types::Value::Null; count];
        let bound: Vec<&dyn rusqlite::ToSql> =
            nulls.iter().map(|v| v as &dyn rusqlite::ToSql).collect();
        let details: Result<Vec<String>, _> = st
            .query_map(bound.as_slice(), |r| r.get::<_, String>("detail"))
            .and_then(|rows| rows.collect());
        let details = match details {
            Ok(d) => d,
            Err(_) => continue,
        };
        // The plan uses whatever name the FROM/JOIN clause gave the table, so
        // match its own name and any alias.
        let guarded_names: Vec<(&str, Vec<String>)> = SCAN_GUARDED_TABLES
            .iter()
            .map(|table| {
                let mut names = vec![(*table).to_string()];
                names.extend(table_aliases(q.sql, table));
                (*table, names)
            })
            .collect();

        for detail in &details {
            for (table, names) in &guarded_names {
                // CENSUS-RULE: checker.query-plan-full-scan
                if names.iter().any(|n| plan_full_scans_table(detail, n)) {
                    violations.push(format!(
                        "{}: query plan full-scans guarded table '{}' ({}); add an index/PK filter or allowlist it",
                        q.name,
                        table,
                        detail.trim()
                    ));
                }
            }
        }
    }
    violations
}

/// Splits `sql` into identifier and single-character punctuation tokens,
/// unwrapping quoted identifiers and dropping string literals and comments.
/// Enough to tell an alias from what else may follow a table name; not a parser.
fn sql_tokens(sql: &str) -> Vec<String> {
    let mut out = Vec::new();
    let sql = strip_sql_comments(sql);
    let mut chars = sql.chars().peekable();

    while let Some(c) = chars.next() {
        match c {
            '"' | '`' | '[' => {
                let close = if c == '[' { ']' } else { c };
                let mut ident = String::new();
                for n in chars.by_ref() {
                    if n == close {
                        break;
                    }
                    ident.push(n);
                }
                out.push(ident);
            }
            '\'' => {
                // Skip the literal; '' is an embedded quote, not a terminator.
                while let Some(n) = chars.next() {
                    if n == '\'' {
                        if chars.peek() == Some(&'\'') {
                            chars.next();
                        } else {
                            break;
                        }
                    }
                }
            }
            c if c.is_alphanumeric() || c == '_' => {
                let mut ident = String::from(c);
                while let Some(&n) = chars.peek() {
                    if n.is_alphanumeric() || n == '_' {
                        ident.push(n);
                        chars.next();
                    } else {
                        break;
                    }
                }
                out.push(ident);
            }
            c if c.is_whitespace() => {}
            other => out.push(other.to_string()),
        }
    }
    out
}

/// Names `sql` binds `table` to, so a plan naming the alias is still recognised
/// as scanning the guarded table. Only a bare or `AS`-introduced identifier
/// directly after the table name counts; a keyword or punctuation there means
/// the table was not aliased.
fn table_aliases(sql: &str, table: &str) -> Vec<String> {
    /// Words that may legally follow a table reference without being an alias.
    const NOT_AN_ALIAS: &[&str] = &[
        "AS",
        "ON",
        "USING",
        "WHERE",
        "GROUP",
        "ORDER",
        "LIMIT",
        "OFFSET",
        "HAVING",
        "JOIN",
        "INNER",
        "LEFT",
        "RIGHT",
        "FULL",
        "CROSS",
        "NATURAL",
        "OUTER",
        "UNION",
        "EXCEPT",
        "INTERSECT",
        "SET",
        "VALUES",
        "RETURNING",
        "WINDOW",
        "AND",
        "OR",
        "NOT",
        "SELECT",
        "FROM",
        "INDEXED",
        "BY",
        "WITH",
    ];

    let tokens = sql_tokens(sql);
    let mut aliases = Vec::new();

    for (i, token) in tokens.iter().enumerate() {
        if !token.eq_ignore_ascii_case(table) {
            continue;
        }
        let mut j = i + 1;
        if tokens.get(j).is_some_and(|t| t.eq_ignore_ascii_case("AS")) {
            j += 1;
        }
        let Some(candidate) = tokens.get(j) else {
            continue;
        };
        let is_identifier = candidate
            .chars()
            .next()
            .is_some_and(|c| c.is_alphabetic() || c == '_');
        if is_identifier
            && !NOT_AN_ALIAS
                .iter()
                .any(|k| candidate.eq_ignore_ascii_case(k))
        {
            aliases.push(candidate.clone());
        }
    }

    aliases
}

/// True when an EQP `detail` line is a full scan of `table`: `SCAN <table>`
/// without `USING (COVERING) INDEX` or `USING INTEGER PRIMARY KEY`.
fn plan_full_scans_table(detail: &str, table: &str) -> bool {
    let rest = match detail.trim().strip_prefix("SCAN ") {
        Some(r) => r,
        None => return false,
    };
    let object = rest.split_whitespace().next().unwrap_or("");
    object == table && !rest.contains("USING")
}

/// Byte offset of the first case-insensitive whole-word match of `word` in
/// `text`, so a keyword inside a longer identifier does not count.
fn find_word(text: &str, word: &str) -> Option<usize> {
    let upper = text.to_ascii_uppercase();
    let word_upper = word.to_ascii_uppercase();
    let bytes = upper.as_bytes();
    let is_ident = |c: u8| (c as char).is_ascii_alphanumeric() || c == b'_';
    let mut from = 0;
    while let Some(rel) = upper[from..].find(&word_upper) {
        let at = from + rel;
        let end = at + word_upper.len();
        let before_ok = at == 0 || !is_ident(bytes[at - 1]);
        let after_ok = end >= bytes.len() || !is_ident(bytes[end]);
        if before_ok && after_ok {
            return Some(at);
        }
        from = at + 1;
    }
    None
}

/// Consumes one SQL identifier (bare, or quoted with `"…"`, `` `…` ``, or
/// `[…]`) from the start of `s`, returning the identifier text (quotes
/// included) and the remainder of `s` after it.
fn take_identifier(s: &str) -> Option<(&str, &str)> {
    let bytes = s.as_bytes();
    if bytes.is_empty() {
        return None;
    }
    match bytes[0] {
        b'"' | b'`' => {
            let close = s[1..].find(bytes[0] as char)? + 1;
            Some((&s[..=close], &s[close + 1..]))
        }
        b'[' => {
            let close = s.find(']')?;
            Some((&s[..=close], &s[close + 1..]))
        }
        _ => {
            let end = s
                .find(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
                .unwrap_or(s.len());
            if end == 0 {
                None
            } else {
                Some((&s[..end], &s[end..]))
            }
        }
    }
}

/// Strips a single layer of `"…"`, `` `…` ``, or `[…]` quoting from a SQL
/// identifier, if present; otherwise returns it unchanged.
fn strip_ident_quotes(s: &str) -> &str {
    let s = s.trim();
    for (open, close) in [("\"", "\""), ("`", "`"), ("[", "]")] {
        if let Some(inner) = s.strip_prefix(open).and_then(|r| r.strip_suffix(close)) {
            return inner;
        }
    }
    s
}

/// Parses `INSERT [OR …] INTO <table> (<col1>, <col2>, …)` into the unquoted
/// table name and column list. `None` without a column list
/// (`INSERT INTO t VALUES …`), which [`check_insert_datetime_columns`] flags.
fn parse_insert_target(sql: &str) -> Option<(String, Vec<String>)> {
    let into_at = find_word(sql, "INTO")?;
    let rest = sql[into_at + 4..].trim_start();
    let (table_raw, after_table) = take_identifier(rest)?;
    let table = strip_ident_quotes(table_raw).to_string();
    let after_table = after_table.trim_start();
    let after_table = after_table.strip_prefix('(')?;
    let close = after_table.find(')')?;
    let columns: Vec<String> = after_table[..close]
        .split(',')
        .map(|c| strip_ident_quotes(c.trim()).to_string())
        .filter(|c| !c.is_empty())
        .collect();
    Some((table, columns))
}

/// Every `INSERT` must name every `DATETIME` column of its table (per `PRAGMA
/// table_info`) in its column list, bound to `DbDateTime` or a literal `NULL`.
/// An omitted column would take the DDL default (`CURRENT_TIMESTAMP` text or
/// NULL) instead of epoch millis. An `INSERT` with no column list is flagged.
pub fn check_insert_datetime_columns(conn: &Connection, queries: &[QueryCheck]) -> Vec<String> {
    let mut violations = Vec::new();
    for q in queries {
        let first_word: String = q
            .sql
            .trim_start()
            .chars()
            .take_while(|c| c.is_ascii_alphabetic())
            .collect();
        if !first_word.eq_ignore_ascii_case("INSERT") {
            continue;
        }
        // CENSUS-RULE: checker.insert-datetime-explicit
        let Some((table, columns)) = parse_insert_target(q.sql) else {
            violations.push(format!(
                "{}: INSERT has no explicit column list (`INSERT INTO <table> VALUES …`) — \
                 a DATETIME column relying on its DDL default could silently receive a \
                 CURRENT_TIMESTAMP text value instead of DbDateTime's epoch-millis; list every \
                 column explicitly",
                q.name
            ));
            continue;
        };
        let mut info_stmt = match conn.prepare(&format!("PRAGMA table_info(\"{table}\")")) {
            Ok(st) => st,
            // Unknown table is already reported by check_module.
            Err(_) => continue,
        };
        let table_cols: rusqlite::Result<Vec<(String, String)>> = info_stmt
            .query_map([], |r| Ok((r.get::<_, String>(1)?, r.get::<_, String>(2)?)))
            .and_then(Iterator::collect);
        let Ok(table_cols) = table_cols else { continue };
        for (col_name, decltype) in &table_cols {
            if decltype.eq_ignore_ascii_case("DATETIME")
                && !columns.iter().any(|c| c.eq_ignore_ascii_case(col_name))
            {
                violations.push(format!(
                    "{}: INSERT into {table} omits DATETIME column '{col_name}' from its column \
                     list — list it explicitly (bind DbDateTime, or a literal NULL if the value \
                     is not yet known) so it never falls back to the DDL default",
                    q.name
                ));
            }
        }
    }
    violations
}

/// CENSUS-RULE: checker.handwritten-sql-registered — every hand-written SQL
/// statement in a repos module takes its SQL from an UPPER_SNAKE const that a
/// `QueryCheck` in the same file also references (`sql: CONST`), so the checker
/// validates the string that runs. Literals and `format!` are violations.
/// Calls on `st`/`stmt` are prepared-statement methods and are skipped.
pub fn check_handwritten_sql(files: &[(String, String)]) -> Vec<String> {
    let mut violations = Vec::new();
    for (name, src) in files {
        let mut used_consts: Vec<String> = Vec::new();
        for (token, receiver_sensitive) in [
            ("prepare_cached(", false),
            (".prepare(", false),
            ("execute_batch(", false),
            (".execute(", true),
            (".query_row(", true),
            (".query_map(", true),
        ] {
            let mut from = 0;
            while let Some(pos) = src[from..].find(token) {
                let at = from + pos;
                from = at + token.len();
                if receiver_sensitive {
                    let recv: String = src[..at]
                        .chars()
                        .rev()
                        .take_while(|c| c.is_alphanumeric() || *c == '_')
                        .collect::<String>()
                        .chars()
                        .rev()
                        .collect();
                    if recv == "st" || recv == "stmt" {
                        continue;
                    }
                }
                let arg = src[at + token.len()..]
                    .trim_start_matches(|c: char| c.is_whitespace())
                    .trim_start_matches('&');
                let line_no = src[..at].lines().count();
                if arg.starts_with('"') || arg.starts_with("r\"") || arg.starts_with("r#\"") {
                    violations.push(format!(
                        "{name}:{line_no}: inline SQL literal at `{token}` — extract an UPPER_SNAKE const shared with a QueryCheck"
                    ));
                } else if arg.starts_with("format!") {
                    violations.push(format!(
                        "{name}:{line_no}: format!-built SQL at `{token}` — dynamic SQL must go through DynamicQuery"
                    ));
                } else {
                    let ident: String = arg
                        .chars()
                        .take_while(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || *c == '_')
                        .collect();
                    if ident.len() >= 2 && arg[ident.len()..].starts_with([',', ')']) {
                        used_consts.push(ident);
                    } else {
                        violations.push(format!(
                            "{name}:{line_no}: non-const SQL argument at `{token}` — pass an UPPER_SNAKE const shared with a QueryCheck"
                        ));
                    }
                }
            }
        }
        for c in used_consts {
            if !src.contains(&format!("sql: {c}")) {
                violations.push(format!(
                    "{name}: const `{c}` is executed but no QueryCheck references it (`sql: {c}` missing) — the checker cannot vouch for it"
                ));
            }
        }
    }
    violations
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strip_sql_comments_strips_line_and_block_comments() {
        let sql = "SELECT id -- old: LEFT JOIN X\n  FROM Foo /* inline note */ WHERE id = 1";
        let stripped = strip_sql_comments(sql);
        assert!(
            !stripped.contains("LEFT JOIN X"),
            "line comment text must be gone: {stripped:?}"
        );
        assert!(
            !stripped.contains("inline note"),
            "block comment text must be gone: {stripped:?}"
        );
        assert!(
            stripped.contains("FROM Foo"),
            "live SQL must survive: {stripped:?}"
        );
        assert!(
            stripped.contains("WHERE id = 1"),
            "live SQL after a mid-statement block comment must survive: {stripped:?}"
        );
    }

    #[test]
    fn strip_sql_comments_preserves_string_literals_containing_comment_markers() {
        // A literal like 'a--b' or '/* not a comment */' is not a comment.
        let sql = "SELECT 'a--b', '/* not a comment */' FROM Foo";
        let stripped = strip_sql_comments(sql);
        assert!(
            stripped.contains("'a--b'"),
            "a string literal containing '--' must be untouched: {stripped:?}"
        );
        assert!(
            stripped.contains("'/* not a comment */'"),
            "a string literal containing '/*' must be untouched: {stripped:?}"
        );
    }

    #[test]
    fn sql_tokens_drops_a_commented_out_left_join() {
        let sql = "-- old: LEFT JOIN Bar b ON b.id = Foo.id\nSELECT Foo.id FROM Foo";
        let tokens = sql_tokens(sql);
        assert!(
            !tokens.iter().any(|t| t.eq_ignore_ascii_case("Bar")),
            "a commented-out table reference must not be tokenized: {tokens:?}"
        );
        assert!(
            !tokens.iter().any(|t| t.eq_ignore_ascii_case("LEFT")),
            "a commented-out LEFT keyword must not be tokenized: {tokens:?}"
        );
    }

    #[test]
    fn unambiguous_left_join_tables_ignores_a_phantom_left_join_in_a_comment() {
        // The commented-out "LEFT JOIN Bar" must not count as a join.
        let sql = "-- old shape: LEFT JOIN Bar b ON b.foo_id = Foo.id\nSELECT Foo.id FROM Foo";
        let widened = unambiguous_left_join_tables(sql);
        assert!(
            !widened.contains("BAR"),
            "a LEFT JOIN mentioned only in a comment must not count: {widened:?}"
        );
    }

    #[test]
    fn unambiguous_left_join_tables_counts_comma_introduced_tables() {
        // `Foo` is introduced twice (comma join and LEFT JOIN), so it is
        // ambiguous and not widened.
        let sql = "SELECT Foo.label FROM Bar, Foo LEFT JOIN Foo f2 ON f2.id = Foo.parent_id";
        let widened = unambiguous_left_join_tables(sql);
        assert!(
            !widened.contains("FOO"),
            "a table introduced both by a comma join and a LEFT JOIN must be treated as \
             ambiguous, not unambiguously widened: {widened:?}"
        );
    }

    #[test]
    fn sql_has_positional_param_ignores_a_question_mark_in_a_comment() {
        assert!(
            !sql_has_positional_param("SELECT id FROM Foo -- why?\nWHERE id = :id"),
            "a '?' inside a line comment must not read as a positional placeholder"
        );
        assert!(
            sql_has_positional_param("SELECT id FROM Foo WHERE id = ?"),
            "a genuine bare '?' outside any comment or literal must still be caught"
        );
    }
}
