//! Down-script generation for `new_migration`: diffs the `sqlite_master` of the
//! schema before and after a migration's `up` into inverse DDL, which must
//! restore the old schema byte for byte. A rename or DML on an existing table
//! cannot be inverted from the diff and needs a hand-written `down.sql`.

use crate::db_error::{DbError, DbResult};
use crate::schema_dump::{dump_schema, normalize_ddl};
use rusqlite::Connection;
use rusqlite::hooks::{AuthAction, AuthContext, Authorization};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, Mutex};

/// Why the generator cannot write `down.sql` on its own. The CLI turns each
/// into a non-zero exit with an instruction for the developer.
#[derive(Debug)]
pub enum GenError {
    /// A SQLite error while building either surrounding schema or applying the
    /// generated down.
    Sqlite(rusqlite::Error),
    /// Any other DB-layer failure (mirrors [`DbError`]).
    Db(DbError),
    /// The down did not reproduce `S(n-1)`: the schema after `up` and `down`
    /// differs from it.
    RoundTripFailed {
        /// Normalized dump the down should have reproduced (`S(n-1)`).
        expected: String,
        /// Normalized dump the down actually produced.
        actual: String,
    },
}

impl std::fmt::Display for GenError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            GenError::Sqlite(e) => write!(f, "sqlite error during down generation: {e}"),
            GenError::Db(e) => write!(f, "db error during down generation: {e}"),
            GenError::RoundTripFailed { expected, actual } => write!(
                f,
                "round-trip failed: applying up then the down does not restore the prior schema.\n\
                 --- expected (before this migration) ---\n{expected}\n\
                 --- actual (after up + generated down) ---\n{actual}"
            ),
        }
    }
}

impl std::error::Error for GenError {}

impl From<rusqlite::Error> for GenError {
    fn from(e: rusqlite::Error) -> Self {
        GenError::Sqlite(e)
    }
}

impl From<DbError> for GenError {
    fn from(e: DbError) -> Self {
        GenError::Db(e)
    }
}

/// A human touchpoint the diff cannot resolve, flagged for developer action.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HumanAction {
    /// The `up` renames a column, or both removes and adds columns of an existing
    /// table (indistinguishable from a rename). The developer must hand-write the
    /// reverse rename so data is kept.
    Rename,
    /// The `up` runs `INSERT`/`UPDATE`/`DELETE` on tables that existed before it.
    /// Each entry is a `"<OP> <table>"` label. The developer must supply and
    /// confirm an inverse `down.sql`.
    Dml(Vec<String>),
}

/// What the generator found when analysing an `up` against its predecessors:
/// the flags that gate auto-generation.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct UpAnalysis {
    /// Set when a rename (or rename-shaped column change) is present.
    pub rename: bool,
    /// DML operations the `up` performs on pre-existing tables (empty when none).
    pub dml_on_existing: Vec<String>,
}

impl UpAnalysis {
    /// The human touchpoints implied by this analysis, in a stable order.
    pub fn human_actions(&self) -> Vec<HumanAction> {
        let mut out = Vec::new();
        if self.rename {
            out.push(HumanAction::Rename);
        }
        if !self.dml_on_existing.is_empty() {
            out.push(HumanAction::Dml(self.dml_on_existing.clone()));
        }
        out
    }
}

/// One table's stored DDL plus its ordered column names.
struct TableInfo {
    ddl: String,
    columns: Vec<String>,
}

/// The part of `sqlite_master` the diff works on: user tables, and user indexes
/// and triggers with a non-null `sql` (not SQLite's implicit auto-indexes).
/// Bookkeeping tables are left out as in [`dump_schema`].
struct Schema {
    tables: BTreeMap<String, TableInfo>,
    /// index name -> (owning table, stored DDL).
    indexes: BTreeMap<String, (String, String)>,
    /// trigger name -> (owning table, stored DDL).
    triggers: BTreeMap<String, (String, String)>,
}

/// Applies `ups` in order to a new in-memory connection with foreign keys off,
/// as the migration runner does. Also used by [`crate::manifest`].
pub(crate) fn build(ups: &[&str]) -> DbResult<Connection> {
    let conn = Connection::open_in_memory()?;
    conn.pragma_update(None, "foreign_keys", "OFF")?;
    for up in ups {
        conn.execute_batch(up)?;
    }
    Ok(conn)
}

/// The ordered column names of `table`, by `cid`.
fn table_columns(conn: &Connection, table: &str) -> DbResult<Vec<String>> {
    let mut stmt = conn.prepare(&format!("PRAGMA table_info(\"{table}\")"))?;
    let rows = stmt.query_map([], |row| row.get::<_, String>(1))?;
    Ok(rows.collect::<Result<Vec<_>, _>>()?)
}

/// Reads the diff-relevant schema of `conn`.
fn read_schema(conn: &Connection) -> DbResult<Schema> {
    let mut tables = BTreeMap::new();
    let mut indexes = BTreeMap::new();
    let mut triggers = BTreeMap::new();

    let mut stmt = conn.prepare(
        "SELECT type, name, tbl_name, sql FROM sqlite_master \
         WHERE sql IS NOT NULL \
           AND name NOT LIKE 'sqlite_%' \
           AND tbl_name NOT IN ('_migrations', '_prisma_migrations') \
           AND name NOT IN ('_migrations', '_prisma_migrations')",
    )?;
    let rows = stmt
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;

    for (type_, name, tbl_name, sql) in rows {
        match type_.as_str() {
            "table" => {
                let columns = table_columns(conn, &name)?;
                tables.insert(name, TableInfo { ddl: sql, columns });
            }
            "index" => {
                indexes.insert(name, (tbl_name, sql));
            }
            "trigger" => {
                triggers.insert(name, (tbl_name, sql));
            }
            // No migration creates views.
            _ => {}
        }
    }

    Ok(Schema {
        tables,
        indexes,
        triggers,
    })
}

/// Quotes an identifier for embedding in generated SQL.
fn quote(ident: &str) -> String {
    format!("\"{}\"", ident.replace('"', "\"\""))
}

/// Names in `a` but not in `b`, preserving `a`'s order.
fn difference<'a>(a: &'a [String], b: &[String]) -> Vec<&'a String> {
    let set: BTreeSet<&String> = b.iter().collect();
    a.iter().filter(|c| !set.contains(*c)).collect()
}

/// Names present in both `a` and `b`, in `a`'s order.
fn intersection<'a>(a: &'a [String], b: &[String]) -> Vec<&'a String> {
    let set: BTreeSet<&String> = b.iter().collect();
    a.iter().filter(|c| set.contains(*c)).collect()
}

/// True when `ALTER TABLE … DROP COLUMN` for every column in `added` works on
/// the real `S(n)` schema and leaves `table` with DDL equal to `old_ddl`.
/// SQLite refuses it for PK, unique, indexed or generated-referenced columns;
/// the caller then rebuilds.
fn drop_column_feasible(all_ups: &[&str], table: &str, added: &[&String], old_ddl: &str) -> bool {
    let conn = match build(all_ups) {
        Ok(c) => c,
        Err(_) => return false,
    };
    for col in added {
        let stmt = format!("ALTER TABLE {} DROP COLUMN {}", quote(table), quote(col));
        if conn.execute_batch(&stmt).is_err() {
            return false;
        }
    }
    let got: Result<String, _> = conn.query_row(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?1",
        [table],
        |r| r.get(0),
    );
    match got {
        Ok(ddl) => normalize_ddl(&ddl) == normalize_ddl(old_ddl),
        Err(_) => false,
    }
}

/// The statements that restore `table` from its `new` shape to its `old` one:
/// rename the table aside, recreate it from the old DDL, copy the shared
/// columns, drop the aside table. Columns only in `old` come back empty.
fn rebuild_table(table: &str, old: &TableInfo, new: &TableInfo, out: &mut Vec<String>) {
    let tmp = format!("{table}_dgtmp");
    let shared = intersection(&old.columns, &new.columns);

    out.push(format!(
        "ALTER TABLE {} RENAME TO {};",
        quote(table),
        quote(&tmp)
    ));
    out.push(format!("{};", old.ddl.trim_end_matches(';')));
    if !shared.is_empty() {
        let cols = shared
            .iter()
            .map(|c| quote(c))
            .collect::<Vec<_>>()
            .join(", ");
        out.push(format!(
            "INSERT INTO {} ({}) SELECT {} FROM {};",
            quote(table),
            cols,
            cols,
            quote(&tmp)
        ));
    }
    out.push(format!("DROP TABLE {};", quote(&tmp)));
}

/// Builds the inverse DDL turning `new` (`S(n)`) back into `old` (`S(n-1)`):
/// drop new or changed triggers and indexes, restore table shapes, then
/// recreate the old indexes and triggers a rebuild removed or the up changed.
fn diff_down(all_ups: &[&str], old: &Schema, new: &Schema) -> Vec<String> {
    let mut drop_triggers = Vec::new();
    let mut drop_indexes = Vec::new();
    let mut table_stmts = Vec::new();
    let mut create_indexes = Vec::new();
    let mut create_triggers = Vec::new();

    // Tables the down rebuilds or recreates, whose indexes and triggers must
    // all be recreated.
    let mut wiped_tables: BTreeSet<String> = BTreeSet::new();

    // --- triggers added or changed by the up: drop them ---
    for (name, (_tbl, new_sql)) in &new.triggers {
        if old.triggers.get(name).map(|(_, s)| s) != Some(new_sql) {
            drop_triggers.push(format!("DROP TRIGGER IF EXISTS {};", quote(name)));
        }
    }

    // --- indexes added or changed by the up: drop them ---
    for (name, (_tbl, new_sql)) in &new.indexes {
        if old.indexes.get(name).map(|(_, s)| s) != Some(new_sql) {
            drop_indexes.push(format!("DROP INDEX IF EXISTS {};", quote(name)));
        }
    }

    // --- created tables: drop ---
    for name in new.tables.keys() {
        if !old.tables.contains_key(name) {
            table_stmts.push(format!("DROP TABLE IF EXISTS {};", quote(name)));
        }
    }

    // --- dropped tables: recreate from the old DDL ---
    for (name, info) in &old.tables {
        if !new.tables.contains_key(name) {
            table_stmts.push(format!("{};", info.ddl.trim_end_matches(';')));
            wiped_tables.insert(name.clone());
        }
    }

    // --- changed tables: DROP COLUMN when SQLite permits, else rebuild ---
    for (name, old_info) in &old.tables {
        let Some(new_info) = new.tables.get(name) else {
            continue;
        };
        if normalize_ddl(&old_info.ddl) == normalize_ddl(&new_info.ddl) {
            continue;
        }
        let added = difference(&new_info.columns, &old_info.columns);
        let removed = difference(&old_info.columns, &new_info.columns);
        if removed.is_empty()
            && !added.is_empty()
            && drop_column_feasible(all_ups, name, &added, &old_info.ddl)
        {
            for col in &added {
                table_stmts.push(format!(
                    "ALTER TABLE {} DROP COLUMN {};",
                    quote(name),
                    quote(col)
                ));
            }
        } else {
            rebuild_table(name, old_info, new_info, &mut table_stmts);
            wiped_tables.insert(name.clone());
        }
    }

    // --- recreate old indexes the down removed or the up changed ---
    for (name, (tbl, old_sql)) in &old.indexes {
        let unchanged_present = new.indexes.get(name).map(|(_, s)| s) == Some(old_sql);
        if wiped_tables.contains(tbl) || !unchanged_present {
            create_indexes.push(format!("{};", old_sql.trim_end_matches(';')));
        }
    }

    // --- recreate old triggers the down removed or the up changed ---
    for (name, (tbl, old_sql)) in &old.triggers {
        let unchanged_present = new.triggers.get(name).map(|(_, s)| s) == Some(old_sql);
        if wiped_tables.contains(tbl) || !unchanged_present {
            create_triggers.push(format!("{};", old_sql.trim_end_matches(';')));
        }
    }

    let mut out = Vec::new();
    out.extend(drop_triggers);
    out.extend(drop_indexes);
    out.extend(table_stmts);
    out.extend(create_indexes);
    out.extend(create_triggers);
    out
}

/// Generates the `down.sql` body that inverts `up` (applied after `prev_ups`),
/// checked to turn `S(n)` back into a byte-identical `S(n-1)`; otherwise
/// [`GenError::RoundTripFailed`]. Renames and DML are flagged separately by
/// [`analyze_up`].
pub fn generate_down(prev_ups: &[&str], up: &str) -> Result<String, GenError> {
    let old_conn = build(prev_ups)?;
    let old = read_schema(&old_conn)?;

    let mut new_ups: Vec<&str> = prev_ups.to_vec();
    new_ups.push(up);
    let new_conn = build(&new_ups)?;
    let new = read_schema(&new_conn)?;

    let stmts = diff_down(&new_ups, &old, &new);
    let down = if stmts.is_empty() {
        // A migration with no schema change (data only, flagged as DML) has
        // an empty inverse.
        String::new()
    } else {
        format!("{}\n", stmts.join("\n"))
    };

    verify_round_trip(prev_ups, up, &down)?;
    Ok(down)
}

/// Applies `up` then `down` on a new `S(n-1)` and checks the normalized schema
/// equals `S(n-1)`'s. Checks generated downs and verifies hand-written ones.
pub fn verify_round_trip(prev_ups: &[&str], up: &str, down: &str) -> Result<(), GenError> {
    let before = build(prev_ups)?;
    let expected = dump_schema(&before)?;

    let after = build(prev_ups)?;
    after.execute_batch(up)?;
    after.execute_batch(down)?;
    let actual = dump_schema(&after)?;

    // CENSUS-RULE: downgen.round-trip
    if actual == expected {
        Ok(())
    } else {
        Err(GenError::RoundTripFailed { expected, actual })
    }
}

/// The schema after `prev_ups` then `up`, through the shared normalizer. For
/// the newest migration this is what `new_migration` writes to
/// `baseline/baseline.sql`.
pub fn full_schema_dump(prev_ups: &[&str], up: &str) -> DbResult<String> {
    let mut ups: Vec<&str> = prev_ups.to_vec();
    ups.push(up);
    let conn = build(&ups)?;
    dump_schema(&conn)
}

/// The marker comment inside the migration `vec!` of `get_migrations()` in
/// `lib.rs`. `new_migration` inserts each new `MigrationDef` directly above it.
pub const MIGRATION_LIST_ANCHOR: &str =
    "// new-migration:anchor — the tool inserts new MigrationDef entries directly above this line";

/// Why [`insert_migration_entry`] could not place `entry` in `lib_src`.
#[derive(Debug, PartialEq, Eq)]
pub enum InsertError {
    /// [`MIGRATION_LIST_ANCHOR`] does not appear in `lib_src` at all.
    AnchorMissing,
    /// [`MIGRATION_LIST_ANCHOR`] appears more than once.
    AnchorDuplicated,
    /// The source or entry is not in the generated migration-list shape.
    EntryUnrecognized,
    /// An entry with this name exists, but it differs or is ambiguous.
    ExistingEntryConflict { name: String },
}

impl std::fmt::Display for InsertError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            InsertError::AnchorMissing => write!(
                f,
                "no `{MIGRATION_LIST_ANCHOR}` marker found in lib.rs — add it directly above the \
                 closing `];` of get_migrations()'s migration list"
            ),
            InsertError::AnchorDuplicated => write!(
                f,
                "more than one `{MIGRATION_LIST_ANCHOR}` marker found in lib.rs — the insertion \
                 point is ambiguous; there must be exactly one"
            ),
            InsertError::EntryUnrecognized => write!(
                f,
                "migration list or requested entry is not in the recognized generated shape; \
                 inspect and update the metadata manually"
            ),
            InsertError::ExistingEntryConflict { name } => write!(
                f,
                "migration `{name}` already exists but its derived metadata/entry content differs \
                 or its identity/block is ambiguous or unrecognized; update the existing metadata \
                 manually (no source was changed)"
            ),
        }
    }
}

impl std::error::Error for InsertError {}

/// Inserts a generated `MigrationDef { … },` block directly above the
/// migration-list anchor. A rerun with the same name succeeds unchanged only
/// when the whole entry matches (ignoring indentation and CRLF); otherwise it
/// refuses without rewriting. Recognizes the generated shape only.
pub fn insert_migration_entry(lib_src: &str, entry: &str) -> Result<String, InsertError> {
    let anchor_count = lib_src.matches(MIGRATION_LIST_ANCHOR).count();
    if anchor_count == 0 {
        return Err(InsertError::AnchorMissing);
    }
    if anchor_count > 1 {
        return Err(InsertError::AnchorDuplicated);
    }

    let requested: Vec<&str> = entry.lines().map(str::trim).collect();
    if !is_generated_entry(&requested) {
        return Err(InsertError::EntryUnrecognized);
    }
    let name = requested[1]
        .strip_prefix("name: \"")
        .and_then(|s| s.strip_suffix("\","))
        .filter(|s| !s.is_empty() && !s.contains(['"', '\\']))
        .ok_or(InsertError::EntryUnrecognized)?;
    let conflict = || InsertError::ExistingEntryConflict { name: name.into() };

    // Only look for the name inside the anchored vector, and refuse any
    // layout this does not recognize.
    let lines: Vec<&str> = lib_src.lines().map(str::trim).collect();
    let anchor = lines
        .iter()
        .position(|line| *line == MIGRATION_LIST_ANCHOR)
        .ok_or(InsertError::EntryUnrecognized)?;
    let open = lines[..anchor]
        .iter()
        .rposition(|line| *line == "let migrations = vec![")
        .ok_or(InsertError::EntryUnrecognized)?;
    let close = lines[open + 1..]
        .iter()
        .position(|line| *line == "];")
        .map(|i| open + 1 + i)
        .filter(|i| *i > anchor)
        .ok_or(InsertError::EntryUnrecognized)?;
    let list = &lines[open + 1..close];
    let quoted_name = format!("\"{name}\"");
    let identities = list
        .iter()
        .map(|line| line.matches(&quoted_name).count())
        .sum::<usize>();
    if identities != 0 {
        if identities != 1
            || list
                .iter()
                .any(|line| line.contains("/*") || line.contains("*/"))
        {
            return Err(conflict());
        }
        // Only top-level generated blocks and the historical macro form
        // count as an existing entry; custom, nested or commented blocks do
        // not, even with matching text.
        let mut i = 0;
        let mut matched = false;
        while i < list.len() {
            let line = list[i];
            if line.is_empty() || line.starts_with("//") {
                i += 1;
            } else if line.starts_with("historical_migration!(\"") && line.ends_with("\"),") {
                if line.contains(&quoted_name) {
                    return Err(conflict());
                }
                i += 1;
            } else if let Some(block) = list.get(i..i + 7).filter(|block| is_generated_entry(block))
            {
                if block[1] == requested[1] {
                    if block != requested.as_slice() {
                        return Err(conflict());
                    }
                    matched = true;
                }
                i += 7;
            } else {
                return Err(conflict());
            }
        }
        if matched {
            return Ok(lib_src.to_string());
        }
        return Err(conflict());
    }

    let anchor_pos = lib_src
        .find(MIGRATION_LIST_ANCHOR)
        .expect("anchor_count == 1 checked above");
    let line_start = lib_src[..anchor_pos]
        .rfind('\n')
        .map(|i| i + 1)
        .unwrap_or(0);

    let mut out = String::with_capacity(lib_src.len() + entry.len() + 1);
    out.push_str(&lib_src[..line_start]);
    for line in entry.lines() {
        out.push_str(line);
        out.push('\n');
    }
    out.push_str(&lib_src[line_start..]);
    Ok(out)
}

/// The fixed seven-line block the tool writes. Field values are compared too;
/// other formatting is refused.
fn is_generated_entry(lines: &[&str]) -> bool {
    lines.len() == 7
        && lines[0] == "MigrationDef {"
        && lines[1].starts_with("name: \"")
        && lines[1].ends_with("\",")
        && lines[2].starts_with("up_sql: include_str!(")
        && lines[3].starts_with("down_sql: Some(include_str!(")
        && lines[4].starts_with("kind: MigrationKind::")
        && lines[5].starts_with("data_down: \"")
        && lines[6] == "},"
}

/// Analyses `up` (applied after `prev_ups`) for the touchpoints the schema diff
/// cannot resolve: renames and DML on pre-existing tables.
pub fn analyze_up(prev_ups: &[&str], up: &str) -> DbResult<UpAnalysis> {
    let dml_on_existing = detect_dml_on_existing_tables(prev_ups, up)?;
    let rename = detect_rename(prev_ups, up)?;
    Ok(UpAnalysis {
        rename,
        dml_on_existing,
    })
}

/// The DML `up` runs against tables that existed in `S(n-1)`, as SQLite's
/// authorizer reports it. Writes to tables the migration creates (a rebuild's
/// temp table) are not reported.
pub fn detect_dml_on_existing_tables(prev_ups: &[&str], up: &str) -> DbResult<Vec<String>> {
    // CENSUS-RULE: downgen.dml-flag
    let conn = build(prev_ups)?;
    let existing: BTreeSet<String> = read_schema(&conn)?.tables.into_keys().collect();

    // SQLite authorizes DROP TABLE and then its implicit DELETE on the same
    // table. Only that paired DELETE is exempt; explicit DML before or after
    // a rebuild still counts, DELETE on the same table included.
    let dml: Arc<Mutex<BTreeSet<(String, String)>>> = Arc::new(Mutex::new(BTreeSet::new()));
    let dml_sink = dml.clone();
    let existing_for_hook = existing.clone();
    let mut pending_drop: Option<(Option<String>, String)> = None;
    conn.authorizer(Some(move |ctx: AuthContext<'_>| {
        let drop_context = pending_drop.take();
        match ctx.action {
            AuthAction::Insert { table_name } if existing_for_hook.contains(table_name) => {
                dml_sink
                    .lock()
                    .map(|mut s| s.insert(("INSERT".into(), table_name.to_string())))
                    .ok();
            }
            AuthAction::Delete { table_name }
                if ctx.accessor.is_none()
                    && drop_context.as_ref().is_some_and(|(db, table)| {
                        db.as_deref() == ctx.database_name && table == table_name
                    }) => {}
            AuthAction::Delete { table_name } if existing_for_hook.contains(table_name) => {
                dml_sink
                    .lock()
                    .map(|mut s| s.insert(("DELETE".into(), table_name.to_string())))
                    .ok();
            }
            AuthAction::Update { table_name, .. } if existing_for_hook.contains(table_name) => {
                dml_sink
                    .lock()
                    .map(|mut s| s.insert(("UPDATE".into(), table_name.to_string())))
                    .ok();
            }
            AuthAction::DropTable { table_name } if ctx.accessor.is_none() => {
                pending_drop = Some((
                    ctx.database_name.map(str::to_string),
                    table_name.to_string(),
                ));
            }
            _ => {}
        }
        Authorization::Allow
    }))?;

    let applied = conn.execute_batch(up);
    // Detach the authorizer before returning any error.
    conn.authorizer(None::<fn(AuthContext<'_>) -> Authorization>)?;
    applied?;

    let out = dml
        .lock()
        .expect("dml manifest mutex poisoned")
        .iter()
        .map(|(op, table)| format!("{op} {table}"))
        .collect();
    Ok(out)
}

/// True when `up` renames a column or changes an existing table in a way the
/// diff cannot tell from a rename:
///
/// - `RENAME COLUMN` appears outside literals and comments, or
/// - a table in both schemas both gains and loses a column, or
/// - a dropped table has the same ordered columns as an added one.
pub fn detect_rename(prev_ups: &[&str], up: &str) -> DbResult<bool> {
    // CENSUS-RULE: downgen.rename-flag
    if contains_rename_column(up) {
        return Ok(true);
    }

    let old = read_schema(&build(prev_ups)?)?;
    let mut new_ups: Vec<&str> = prev_ups.to_vec();
    new_ups.push(up);
    let new = read_schema(&build(&new_ups)?)?;

    // A shared table with both an addition and a removal is rename-shaped.
    for (name, old_info) in &old.tables {
        if let Some(new_info) = new.tables.get(name) {
            let added = !difference(&new_info.columns, &old_info.columns).is_empty();
            let removed = !difference(&old_info.columns, &new_info.columns).is_empty();
            if added && removed {
                return Ok(true);
            }
        }
    }

    // A dropped table whose column signature matches an added table is a table
    // rename expressed as drop+create.
    let dropped: Vec<&TableInfo> = old
        .tables
        .iter()
        .filter(|(n, _)| !new.tables.contains_key(*n))
        .map(|(_, info)| info)
        .collect();
    let added: Vec<&TableInfo> = new
        .tables
        .iter()
        .filter(|(n, _)| !old.tables.contains_key(*n))
        .map(|(_, info)| info)
        .collect();
    for d in &dropped {
        if added.iter().any(|a| a.columns == d.columns) {
            return Ok(true);
        }
    }

    Ok(false)
}

/// True when `sql` contains `RENAME COLUMN` outside string literals, quoted
/// identifiers and comments.
fn contains_rename_column(sql: &str) -> bool {
    let stripped = strip_sql_noise(sql).to_ascii_uppercase();
    let mut tokens = stripped.split_whitespace().peekable();
    while let Some(tok) = tokens.next() {
        if tok == "RENAME" && tokens.peek() == Some(&"COLUMN") {
            return true;
        }
    }
    false
}

/// Replaces every string literal, quoted identifier and comment in `sql` with
/// a single space, for keyword scanning.
fn strip_sql_noise(sql: &str) -> String {
    let bytes = sql.as_bytes();
    let mut out = String::with_capacity(sql.len());
    let mut i = 0;
    while i < bytes.len() {
        let c = bytes[i] as char;
        match c {
            '\'' | '"' | '`' => {
                let close = c;
                i += 1;
                while i < bytes.len() {
                    if bytes[i] as char == close {
                        // A doubled delimiter is an escape, not the end.
                        if i + 1 < bytes.len() && bytes[i + 1] as char == close {
                            i += 2;
                            continue;
                        }
                        break;
                    }
                    i += 1;
                }
                out.push(' ');
            }
            '[' => {
                while i < bytes.len() && bytes[i] as char != ']' {
                    i += 1;
                }
                out.push(' ');
            }
            '-' if i + 1 < bytes.len() && bytes[i + 1] as char == '-' => {
                while i < bytes.len() && bytes[i] as char != '\n' {
                    i += 1;
                }
                out.push(' ');
                continue;
            }
            '/' if i + 1 < bytes.len() && bytes[i + 1] as char == '*' => {
                i += 2;
                while i + 1 < bytes.len()
                    && !(bytes[i] as char == '*' && bytes[i + 1] as char == '/')
                {
                    i += 1;
                }
                i += 1; // land on the '/'
                out.push(' ');
            }
            _ => out.push(c),
        }
        i += 1;
    }
    out
}
