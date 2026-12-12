//! Shared schema-dump normalizer.
//!
//! Dumps a database's `sqlite_master` into a deterministic, whitespace-normalized
//! text form, so the same schema gives byte-identical output on SQLite builds
//! that format stored DDL differently. The schema snapshot test, the down-run
//! check and the fresh-install baseline all use it.

use crate::db_error::DbResult;
use rusqlite::Connection;

/// Collapses `sql` to single-spaced tokens, with a space around `(`, `)` and
/// `,`, so formatting in the stored DDL never changes the dump but any real
/// schema change does.
///
/// Single-quoted literals are copied byte for byte: their contents are data
/// (`DEFAULT 'a,b'`), and [`executable_statements`] replays this dump as DDL.
/// `''` is an escaped quote and does not close the literal.
fn normalize_whitespace(sql: &str) -> String {
    let mut out = String::with_capacity(sql.len());
    let mut chars = sql.chars().peekable();
    // Set once a separator is due, so whitespace runs and punctuation padding
    // collapse into one space.
    let mut pending_space = false;

    while let Some(c) = chars.next() {
        if c == '\'' {
            if pending_space && !out.is_empty() {
                out.push(' ');
            }
            pending_space = false;
            out.push('\'');
            while let Some(inner) = chars.next() {
                out.push(inner);
                if inner == '\'' {
                    match chars.peek() {
                        Some('\'') => out.push(chars.next().expect("peeked")),
                        _ => break,
                    }
                }
            }
            continue;
        }

        if c.is_whitespace() {
            pending_space = true;
            continue;
        }

        if matches!(c, '(' | ')' | ',') {
            if !out.is_empty() {
                out.push(' ');
            }
            out.push(c);
            pending_space = true;
            continue;
        }

        if pending_space && !out.is_empty() {
            out.push(' ');
        }
        pending_space = false;
        out.push(c);
    }

    out
}

/// The whitespace normalizer [`dump_schema`] applies to each object's DDL,
/// for [`crate::downgen`] to compare one table's DDL in the same form.
pub fn normalize_ddl(sql: &str) -> String {
    normalize_whitespace(sql)
}

/// Dumps every `sqlite_master` row (tables, indexes, triggers, views, and
/// SQLite's auto-indexes with a `NULL` `sql`) as one normalized line per
/// object: `type|name|tbl_name|sql`, ordered by `type` then `name`.
///
/// Leaves out the runner's tables (`_migrations`, `_prisma_migrations`) and
/// SQLite's statistics tables, which `ANALYZE` adds only to a live database.
pub fn dump_schema(conn: &Connection) -> DbResult<String> {
    let mut stmt = conn.prepare(
        "SELECT type, name, tbl_name, sql FROM sqlite_master
         WHERE tbl_name NOT IN (
             '_migrations', '_prisma_migrations',
             'sqlite_stat1', 'sqlite_stat2', 'sqlite_stat3', 'sqlite_stat4'
         )
         ORDER BY type, name",
    )?;
    let rows = stmt.query_map([], |row| {
        let type_: String = row.get(0)?;
        let name: String = row.get(1)?;
        let tbl_name: String = row.get(2)?;
        let sql: Option<String> = row.get(3)?;
        Ok((type_, name, tbl_name, sql))
    })?;

    let mut out = String::new();
    for row in rows {
        let (type_, name, tbl_name, sql) = row?;
        let normalized = sql.as_deref().map(normalize_whitespace).unwrap_or_default();
        out.push_str(&format!("{type_}|{name}|{tbl_name}|{normalized}\n"));
    }
    Ok(out)
}

/// Rebuilds an executable DDL sequence from a [`dump_schema`] dump: every
/// `table` statement first, then `index`, `trigger` and `view`, each ending in
/// a semicolon. Objects SQLite creates itself (empty `sql`, `sqlite_` names)
/// are skipped.
pub fn executable_statements(dump: &str) -> Vec<String> {
    let mut tables = Vec::new();
    let mut indexes = Vec::new();
    let mut triggers = Vec::new();
    let mut views = Vec::new();
    for line in dump.lines() {
        let mut parts = line.splitn(4, '|');
        let ty = parts.next().unwrap_or_default();
        let name = parts.next().unwrap_or_default();
        parts.next(); // tbl_name, not needed to rebuild the statement
        let sql = parts.next().unwrap_or_default();
        if sql.is_empty() || name.starts_with("sqlite_") {
            continue;
        }
        let stmt = format!("{sql};");
        match ty {
            "table" => tables.push(stmt),
            "index" => indexes.push(stmt),
            "trigger" => triggers.push(stmt),
            "view" => views.push(stmt),
            _ => {}
        }
    }
    tables
        .into_iter()
        .chain(indexes)
        .chain(triggers)
        .chain(views)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn migrated() -> (tempfile::TempDir, Connection) {
        let dir = tempfile::tempdir().unwrap();
        let mut conn = Connection::open(dir.path().join("t.db")).unwrap();
        let (m, _n) = crate::get_migrations();
        m.to_latest(&mut conn).unwrap();
        (dir, conn)
    }

    #[test]
    fn analyze_does_not_change_the_dump() {
        // ANALYZE or PRAGMA optimize, run by an outside tool, creates sqlite_stat
        // tables on the live database. The reference schema of a down-run never
        // has them, so counting them would make every downgrade fail.
        let (_d, conn) = migrated();
        let before = dump_schema(&conn).unwrap();

        conn.execute_batch("ANALYZE").unwrap();
        assert!(
            conn.prepare("SELECT 1 FROM sqlite_master WHERE name = 'sqlite_stat1'")
                .unwrap()
                .exists([])
                .unwrap(),
            "ANALYZE should have created sqlite_stat1, otherwise this proves nothing"
        );

        assert_eq!(
            dump_schema(&conn).unwrap(),
            before,
            "statistics tables must not appear in the schema dump"
        );
    }

    #[test]
    fn auto_indexes_are_still_part_of_the_dump() {
        // An sqlite_autoindex_* comes from the same CREATE TABLE on both sides
        // and belongs in the committed baseline.
        let (_d, conn) = migrated();
        let dump = dump_schema(&conn).unwrap();
        assert!(
            dump.contains("sqlite_autoindex_"),
            "auto-indexes must survive the exclusion:\n{dump}"
        );
    }

    #[test]
    fn dump_is_deterministic_and_ordered_by_type_then_name() {
        let (_d, conn) = migrated();
        let a = dump_schema(&conn).unwrap();
        let b = dump_schema(&conn).unwrap();
        assert_eq!(a, b, "dump must be deterministic across calls");
        assert!(
            a.contains("table|Account|Account|"),
            "must include known table:\n{a}"
        );

        // type is non-decreasing and, within a type, name is non-decreasing.
        let mut prev: Option<(String, String)> = None;
        for line in a.lines() {
            let mut parts = line.splitn(4, '|');
            let ty = parts.next().unwrap().to_string();
            let name = parts.next().unwrap().to_string();
            if let Some((pty, pname)) = &prev {
                assert!(
                    (pty.as_str(), pname.as_str()) <= (ty.as_str(), name.as_str()),
                    "rows must be ordered by (type, name): {prev:?} then ({ty}, {name})"
                );
            }
            prev = Some((ty, name));
        }
    }

    #[test]
    fn whitespace_differences_in_stored_ddl_do_not_affect_the_dump() {
        let dir = tempfile::tempdir().unwrap();
        let conn_a = Connection::open(dir.path().join("a.db")).unwrap();
        conn_a
            .execute_batch("CREATE TABLE T (id INTEGER PRIMARY KEY, name TEXT)")
            .unwrap();
        let conn_b = Connection::open(dir.path().join("b.db")).unwrap();
        conn_b
            .execute_batch("CREATE TABLE T (\n  id   INTEGER PRIMARY KEY,\n  name TEXT\n)")
            .unwrap();

        assert_eq!(dump_schema(&conn_a).unwrap(), dump_schema(&conn_b).unwrap());
    }

    #[test]
    fn normalizer_leaves_string_literals_untouched() {
        // `AppConfiguration.modChannels` ships this default. Punctuation inside a
        // quoted literal is data, so spacing it would change the value.
        let sql =
            "CREATE TABLE \"T\" (\"c\" TEXT NOT NULL DEFAULT 'stable:true,beta:true,alpha:true')";
        let normalized = normalize_ddl(sql);
        assert!(
            normalized.contains("'stable:true,beta:true,alpha:true'"),
            "literal must survive normalization, got:\n{normalized}"
        );
    }

    #[test]
    fn normalizer_leaves_parens_inside_literals_untouched() {
        let sql = "CREATE TABLE \"T\" (\"c\" TEXT DEFAULT 'a (b) c')";
        assert!(
            normalize_ddl(sql).contains("'a (b) c'"),
            "parens inside a literal must survive: {}",
            normalize_ddl(sql)
        );
    }

    #[test]
    fn normalizer_handles_doubled_quote_escapes() {
        // '' is SQLite's escape for a quote inside a literal, not its end.
        let sql = "CREATE TABLE \"T\" (\"c\" TEXT DEFAULT 'it''s,fine')";
        let normalized = normalize_ddl(sql);
        assert!(
            normalized.contains("'it''s,fine'"),
            "escaped quote must not terminate the literal, got:\n{normalized}"
        );
    }

    #[test]
    fn normalizer_still_canonicalizes_punctuation_outside_literals() {
        let a = normalize_ddl("CREATE TABLE T (id INTEGER,name TEXT)");
        let b = normalize_ddl("CREATE TABLE T\n(\n  id INTEGER ,\n  name TEXT\n)");
        assert_eq!(a, b, "DDL punctuation outside literals is still canonical");
    }

    #[test]
    fn replayed_baseline_preserves_literal_defaults() {
        // The fresh-install path runs `executable_statements(dump)` as DDL, so a
        // mangled literal would become the column's default.
        let source = Connection::open_in_memory().unwrap();
        source
            .execute_batch(
                "CREATE TABLE \"T\" (\"c\" TEXT NOT NULL DEFAULT 'stable:true,beta:true,alpha:true')",
            )
            .unwrap();

        let dump = dump_schema(&source).unwrap();
        let replayed = Connection::open_in_memory().unwrap();
        replayed
            .execute_batch(&executable_statements(&dump).join("\n"))
            .unwrap();
        replayed
            .execute_batch("INSERT INTO \"T\" DEFAULT VALUES")
            .unwrap();

        let stored: String = replayed
            .query_row("SELECT c FROM \"T\"", [], |r| r.get(0))
            .unwrap();
        assert_eq!(stored, "stable:true,beta:true,alpha:true");
    }

    #[test]
    fn executable_statements_replay_into_the_identical_schema() {
        // The fully migrated dump, replayed through `executable_statements`,
        // reproduces the same schema.
        let (_d, conn) = migrated();
        let dump = dump_schema(&conn).unwrap();

        let dir = tempfile::tempdir().unwrap();
        let replayed = Connection::open(dir.path().join("replayed.db")).unwrap();
        let statements = executable_statements(&dump);
        replayed.execute_batch(&statements.join("\n")).unwrap();

        assert_eq!(
            dump_schema(&replayed).unwrap(),
            dump,
            "replayed schema must be byte-identical"
        );
    }

    #[test]
    fn executable_statements_order_tables_before_indexes_and_triggers() {
        // The dump lists an index before its table ("index" < "table"); tables
        // still run first.
        let dump = "index|T_name_idx|T|CREATE INDEX \"T_name_idx\" ON \"T\" ( \"name\" )\n\
                     table|T|T|CREATE TABLE \"T\" ( \"id\" INTEGER PRIMARY KEY , \"name\" TEXT )\n";
        let statements = executable_statements(dump);
        assert_eq!(statements.len(), 2);
        assert!(
            statements[0].starts_with("CREATE TABLE"),
            "table must come first: {statements:?}"
        );
        assert!(
            statements[1].starts_with("CREATE INDEX"),
            "index must come after its table"
        );

        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(&statements.join("\n")).unwrap();
    }

    #[test]
    fn executable_statements_skip_empty_auto_index_lines() {
        // SQLite's implicit auto-indexes dump with an empty `sql` field; nothing
        // is emitted for them.
        let dump = "index|sqlite_autoindex_T_1|T|\n\
                     table|T|T|CREATE TABLE \"T\" ( \"id\" TEXT NOT NULL PRIMARY KEY )\n";
        let statements = executable_statements(dump);
        assert_eq!(
            statements,
            vec!["CREATE TABLE \"T\" ( \"id\" TEXT NOT NULL PRIMARY KEY );"]
        );
    }

    #[test]
    fn executable_statements_skip_sqlite_sequence() {
        // SQLite creates `sqlite_sequence` itself with the first AUTOINCREMENT
        // table; re-issuing its CREATE TABLE is a reserved-name error.
        let dump = "table|sqlite_sequence|sqlite_sequence|CREATE TABLE sqlite_sequence ( name , seq )\n\
                     table|T|T|CREATE TABLE \"T\" ( \"id\" INTEGER PRIMARY KEY AUTOINCREMENT )\n";
        let statements = executable_statements(dump);
        assert_eq!(
            statements,
            vec!["CREATE TABLE \"T\" ( \"id\" INTEGER PRIMARY KEY AUTOINCREMENT );"]
        );
    }
}
