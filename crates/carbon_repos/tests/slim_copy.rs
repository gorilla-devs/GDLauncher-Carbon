//! The slim copy: the source's whole schema and history, with every cache
//! table left empty, written atomically beside the database.

use carbon_repos::compat::{MigrationSet, OpenVerdict};
use carbon_repos::schema_dump::{dump_schema, executable_statements};
use carbon_repos::slim_copy::{
    CACHE_TABLES, KEPT_TABLES, remove_stale_temp, taken_at, temp_path, write_slim_copy,
};
use rusqlite::{Connection, OpenFlags, params};
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

const SOURCE: &str = "gdl_conf.db";
const TARGET: &str = "gdl_conf.backup-stable.db";

/// A fully migrated database in WAL mode, as the launcher runs it.
fn latest(dir: &Path) -> Connection {
    let mut conn = Connection::open(dir.join(SOURCE)).unwrap();
    conn.pragma_update(None, "journal_mode", "WAL").unwrap();
    carbon_repos::get_migrations()
        .0
        .to_latest(&mut conn)
        .unwrap();
    conn
}

/// The first `count` migrations applied by hand, as a pre-floor build left
/// them: no `_migrations` table and `user_version` 0.
fn first_migrations(dir: &Path, count: usize) -> Connection {
    let conn = Connection::open(dir.join(SOURCE)).unwrap();
    conn.pragma_update(None, "journal_mode", "WAL").unwrap();
    let set = carbon_repos::get_migrations().0;
    for def in &set.migrations[..count] {
        conn.execute_batch(def.up_sql).unwrap();
    }
    conn
}

/// The 2.0.40 shape: the first 25 migrations and Prisma's completed history.
fn legacy(dir: &Path) -> Connection {
    let conn = first_migrations(dir, 25);
    let set = carbon_repos::get_migrations().0;
    conn.execute_batch(
        "CREATE TABLE _prisma_migrations (
            id TEXT PRIMARY KEY NOT NULL,
            checksum TEXT NOT NULL,
            finished_at DATETIME,
            migration_name TEXT NOT NULL,
            logs TEXT,
            rolled_back_at DATETIME,
            started_at DATETIME NOT NULL DEFAULT current_timestamp,
            applied_steps_count INTEGER UNSIGNED NOT NULL DEFAULT 0
        )",
    )
    .unwrap();
    for (index, def) in set.migrations[..25].iter().enumerate() {
        let version = index as i32 + 1;
        conn.execute(
            "INSERT INTO _prisma_migrations (id, checksum, finished_at, migration_name, applied_steps_count)
             VALUES (?1, ?2, ?3, ?4, 1)",
            params![
                format!("attempt-{version}"),
                set.checksum(version),
                1_712_000_000_000_i64 + i64::from(version),
                def.name
            ],
        )
        .unwrap();
    }
    conn
}

fn fill(conn: &Connection) {
    conn.execute_batch(
        "INSERT INTO Account (uuid, username, lastUsed) VALUES ('a1', 'one', 0), ('a2', 'two', 0);
         INSERT INTO InstanceGroup (id, name, groupIndex) VALUES (100, 'group', 0);
         INSERT INTO Instance (id, name, shortpath, \"index\", groupId) VALUES
             (1, 'i1', 'i1', 0, 100), (2, 'i2', 'i2', 1, 100), (3, 'i3', 'i3', 2, 100);
         INSERT INTO Skin (id, skin) VALUES ('s1', randomblob(4096));",
    )
    .unwrap();
    fill_http_cache(conn, 0..50);
    for n in 0..10 {
        conn.execute(
            "INSERT INTO ModMetadata (id, murmur2, sha512, sha1, modloaders) VALUES (?1, ?2, x'00', x'00', '')",
            params![format!("m{n}"), n],
        )
        .unwrap();
    }
}

fn fill_http_cache(conn: &Connection, rows: std::ops::Range<usize>) {
    let mut stmt = conn
        .prepare(
            "INSERT INTO HTTPCache (url, status_code, data) VALUES (?1, 200, randomblob(10240))",
        )
        .unwrap();
    for n in rows {
        stmt.execute([format!("https://example.invalid/{n}")])
            .unwrap();
    }
}

fn open_read_only(path: &Path) -> Connection {
    Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap()
}

fn count(conn: &Connection, table: &str) -> i64 {
    conn.query_row(&format!("SELECT COUNT(*) FROM \"{table}\""), [], |r| {
        r.get(0)
    })
    .unwrap()
}

fn rows(conn: &Connection, sql: &str) -> Vec<Vec<rusqlite::types::Value>> {
    let mut stmt = conn.prepare(sql).unwrap();
    let width = stmt.column_count();
    stmt.query_map([], |r| (0..width).map(|i| r.get(i)).collect())
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap()
}

fn user_version(conn: &Connection) -> i32 {
    conn.pragma_query_value(None, "user_version", |r| r.get(0))
        .unwrap()
}

fn integrity(conn: &Connection) -> String {
    conn.query_row("PRAGMA integrity_check", [], |r| r.get(0))
        .unwrap()
}

fn entries(dir: &Path) -> BTreeSet<String> {
    std::fs::read_dir(dir)
        .unwrap()
        .map(|e| e.unwrap().file_name().into_string().unwrap())
        .collect()
}

fn baseline_tables() -> BTreeSet<String> {
    let dump = include_str!("../baseline/baseline.sql");
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch(&executable_statements(dump).join("\n"))
        .unwrap();
    rows(
        &conn,
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name <> 'sqlite_sequence'",
    )
    .into_iter()
    .map(|r| match &r[0] {
        rusqlite::types::Value::Text(name) => name.clone(),
        other => panic!("table name {other:?}"),
    })
    .collect()
}

#[test]
fn every_baseline_table_is_on_exactly_one_list() {
    let tables = baseline_tables();
    for table in &tables {
        let cache = CACHE_TABLES.contains(&table.as_str());
        let kept = KEPT_TABLES.contains(&table.as_str());
        assert!(
            cache ^ kept,
            "{table} must be on exactly one list (cache: {cache}, kept: {kept})"
        );
    }
    for name in CACHE_TABLES.iter().chain(KEPT_TABLES) {
        assert!(
            tables.contains(*name),
            "{name} is listed but not in the baseline"
        );
    }
    assert_eq!(CACHE_TABLES.len(), 19);
    assert_eq!(KEPT_TABLES.len(), 11);
}

#[test]
fn kept_tables_reference_only_kept_tables() {
    let dir = tempfile::tempdir().unwrap();
    let conn = latest(dir.path());
    for table in KEPT_TABLES {
        let mut stmt = conn
            .prepare(&format!(
                "SELECT \"table\" FROM pragma_foreign_key_list('{table}')"
            ))
            .unwrap();
        let referenced: Vec<String> = stmt
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        for parent in referenced {
            assert!(
                KEPT_TABLES.contains(&parent.as_str()),
                "{table} references {parent}, which a slim copy leaves empty"
            );
        }
    }
}

#[test]
fn the_schema_has_no_triggers_or_views() {
    let dir = tempfile::tempdir().unwrap();
    let conn = latest(dir.path());
    let found = rows(
        &conn,
        "SELECT type, name FROM sqlite_master WHERE type IN ('trigger', 'view')",
    );
    assert!(
        found.is_empty(),
        "the slim copy creates indexes after the rows; a trigger or view needs its order revisited: {found:?}"
    );
}

#[test]
fn the_copy_has_the_same_schema_dump_version_and_kept_rows() {
    let dir = tempfile::tempdir().unwrap();
    let source = latest(dir.path());
    fill(&source);
    source.pragma_update(None, "foreign_keys", "ON").unwrap();
    let target = dir.path().join(TARGET);

    write_slim_copy(&source, &target, SystemTime::now()).unwrap();

    let copy = open_read_only(&target);
    assert_eq!(dump_schema(&copy).unwrap(), dump_schema(&source).unwrap());
    assert_eq!(user_version(&copy), user_version(&source));
    for table in KEPT_TABLES {
        assert_eq!(
            count(&copy, table),
            count(&source, table),
            "rows of {table}"
        );
    }
    assert_eq!(count(&copy, "Account"), 2);
    assert_eq!(count(&copy, "Instance"), 3);
    assert_eq!(
        rows(&copy, "SELECT skin FROM Skin"),
        rows(&source, "SELECT skin FROM Skin")
    );
    for table in CACHE_TABLES {
        assert_eq!(count(&copy, table), 0, "{table} must be empty in the copy");
    }
    let migrations = "SELECT * FROM _migrations ORDER BY version";
    assert_eq!(rows(&copy, migrations), rows(&source, migrations));
    let kept_list = KEPT_TABLES
        .iter()
        .map(|t| format!("'{t}'"))
        .collect::<Vec<_>>()
        .join(",");
    let sequence =
        format!("SELECT * FROM sqlite_sequence WHERE name IN ({kept_list}) ORDER BY name");
    assert!(!rows(&source, &sequence).is_empty());
    assert_eq!(rows(&copy, &sequence), rows(&source, &sequence));
    assert_eq!(integrity(&copy), "ok");
    assert!(rows(&copy, "PRAGMA foreign_key_check").is_empty());
    let journal: String = copy
        .pragma_query_value(None, "journal_mode", |r| r.get(0))
        .unwrap();
    assert_eq!(journal, "delete");

    let foreign_keys: bool = source
        .pragma_query_value(None, "foreign_keys", |r| r.get(0))
        .unwrap();
    assert!(foreign_keys, "the source connection keeps its settings");
    let attached = rows(
        &source,
        "SELECT name FROM pragma_database_list WHERE name <> 'temp'",
    );
    assert_eq!(attached.len(), 1, "the copy is detached: {attached:?}");
}

#[test]
fn the_copy_includes_rows_still_in_the_wal_and_leaves_the_source_alone() {
    let dir = tempfile::tempdir().unwrap();
    let source = latest(dir.path());
    source.pragma_update(None, "wal_autocheckpoint", 0).unwrap();
    source
        .execute_batch("PRAGMA wal_checkpoint(TRUNCATE)")
        .unwrap();
    fill(&source);
    let main_file = std::fs::read(dir.path().join(SOURCE)).unwrap();
    let wal_file = std::fs::read(dir.path().join(format!("{SOURCE}-wal"))).unwrap();
    assert!(!wal_file.is_empty(), "the rows must still be in the WAL");
    let target = dir.path().join(TARGET);

    write_slim_copy(&source, &target, SystemTime::now()).unwrap();

    assert_eq!(count(&open_read_only(&target), "Account"), 2);
    assert_eq!(std::fs::read(dir.path().join(SOURCE)).unwrap(), main_file);
    assert_eq!(
        std::fs::read(dir.path().join(format!("{SOURCE}-wal"))).unwrap(),
        wal_file
    );
}

#[test]
fn a_row_whose_parent_is_gone_is_copied_as_it_is() {
    // Older builds left such rows behind; a copy that refused them would leave
    // exactly those users without one.
    let dir = tempfile::tempdir().unwrap();
    let source = latest(dir.path());
    source.pragma_update(None, "foreign_keys", "OFF").unwrap();
    source
        .execute_batch(
            "INSERT INTO Instance (id, name, shortpath, \"index\", groupId) VALUES (9, 'orphan', 'orphan', 0, 999)",
        )
        .unwrap();
    source.pragma_update(None, "foreign_keys", "ON").unwrap();
    let target = dir.path().join(TARGET);

    write_slim_copy(&source, &target, SystemTime::now()).unwrap();

    assert_eq!(count(&open_read_only(&target), "Instance"), 1);
}

#[test]
fn the_copy_of_a_database_with_a_legacy_history_keeps_it() {
    let dir = tempfile::tempdir().unwrap();
    let source = legacy(dir.path());
    fill(&source);
    let target = dir.path().join(TARGET);

    write_slim_copy(&source, &target, SystemTime::now()).unwrap();

    let history = "SELECT * FROM _prisma_migrations ORDER BY id";
    let mut copy = Connection::open(&target).unwrap();
    assert_eq!(rows(&copy, history), rows(&source, history));
    assert_eq!(user_version(&copy), 0);

    let set: MigrationSet = carbon_repos::get_migrations().0;
    set.convert_legacy_history(&mut copy).unwrap();
    assert_eq!(set.open(&mut copy, &target).unwrap(), OpenVerdict::Proceed);
    assert_eq!(count(&copy, "Account"), 2);
}

#[test]
fn a_copy_of_a_database_without_a_preference_table_works() {
    let dir = tempfile::tempdir().unwrap();
    let source = first_migrations(dir.path(), 10);
    let target = dir.path().join(TARGET);

    write_slim_copy(&source, &target, SystemTime::now()).unwrap();

    let copy = open_read_only(&target);
    assert_eq!(dump_schema(&copy).unwrap(), dump_schema(&source).unwrap());
}

#[test]
fn the_copy_is_small_whatever_the_cache_holds() {
    let dir = tempfile::tempdir().unwrap();
    let source = latest(dir.path());
    fill(&source);
    fill_http_cache(&source, 50..2_000);
    assert_eq!(count(&source, "HTTPCache"), 2_000);
    let target = dir.path().join(TARGET);

    write_slim_copy(&source, &target, SystemTime::now()).unwrap();

    let size = std::fs::metadata(&target).unwrap().len();
    assert!(size < 1_000_000, "the copy is {size} bytes");
}

#[test]
fn the_copy_says_when_it_was_taken() {
    let dir = tempfile::tempdir().unwrap();
    let source = latest(dir.path());
    let target = dir.path().join(TARGET);
    let when = SystemTime::now() - Duration::from_secs(3 * 24 * 3600);

    write_slim_copy(&source, &target, when).unwrap();

    let read = taken_at(&target).unwrap().expect("a slim copy has a date");
    let gap = read.duration_since(when).unwrap_or_else(|e| e.duration());
    assert!(gap <= Duration::from_secs(1), "{read:?} vs {when:?}");

    let text = dir.path().join("notes.txt");
    std::fs::write(&text, "not a database, just a few words").unwrap();
    assert_eq!(taken_at(&text).unwrap(), None);
    assert_eq!(taken_at(&dir.path().join("missing.db")).unwrap(), None);
    assert_eq!(
        taken_at(&dir.path().join(SOURCE)).unwrap(),
        None,
        "the live database is not a slim copy"
    );
}

#[test]
fn nothing_is_left_beside_the_copy() {
    let dir = tempfile::tempdir().unwrap();
    let source = latest(dir.path());
    fill(&source);
    let before = entries(dir.path());
    let target = dir.path().join(TARGET);

    write_slim_copy(&source, &target, SystemTime::now()).unwrap();
    // A second write replaces the first through the same steps.
    write_slim_copy(&source, &target, SystemTime::now()).unwrap();

    let mut expected = before;
    expected.insert(TARGET.to_string());
    assert_eq!(entries(dir.path()), expected);
}

#[test]
fn a_failed_copy_leaves_the_previous_file_untouched() {
    let dir = tempfile::tempdir().unwrap();
    let source = latest(dir.path());
    fill(&source);
    let target = dir.path().join(TARGET);
    write_slim_copy(&source, &target, SystemTime::now()).unwrap();
    let first = std::fs::read(&target).unwrap();

    let blocker: PathBuf = temp_path(&target);
    std::fs::create_dir(&blocker).unwrap();
    source
        .execute("DELETE FROM Account WHERE uuid = 'a1'", [])
        .unwrap();

    assert!(write_slim_copy(&source, &target, SystemTime::now()).is_err());
    assert_eq!(std::fs::read(&target).unwrap(), first);
    assert!(blocker.is_dir());
}

#[test]
fn a_copy_that_fails_once_attached_leaves_the_connection_ready_for_the_migration() {
    let dir = tempfile::tempdir().unwrap();
    let mut source = latest(dir.path());
    fill(&source);
    // A view that names the source's own schema: valid there, refused once
    // the copy tries to create it in the attached file, after every row has
    // gone in.
    source
        .execute_batch("CREATE VIEW AccountNames AS SELECT username FROM main.Account;")
        .unwrap();
    source.pragma_update(None, "foreign_keys", "ON").unwrap();
    let before = entries(dir.path());
    let target = dir.path().join(TARGET);

    let error = write_slim_copy(&source, &target, SystemTime::now()).unwrap_err();

    assert!(
        error
            .to_string()
            .contains("cannot reference objects in database main"),
        "the copy failed inside the attached file: {error}"
    );
    let attached = rows(
        &source,
        "SELECT name FROM pragma_database_list WHERE name <> 'temp'",
    );
    assert_eq!(attached.len(), 1, "nothing stays attached: {attached:?}");
    assert!(source.is_autocommit(), "no transaction is left open");
    let foreign_keys: bool = source
        .pragma_query_value(None, "foreign_keys", |r| r.get(0))
        .unwrap();
    assert!(foreign_keys, "the connection keeps its settings");
    assert_eq!(entries(dir.path()), before, "nothing is left beside it");

    // The forward migration of the open runs on this same connection.
    let mut newer = carbon_repos::get_migrations().0;
    newer.migrations.push(carbon_repos::compat::MigrationDef {
        name: "99_add_widget",
        up_sql: "CREATE TABLE Widget (id INTEGER PRIMARY KEY);",
        down_sql: Some("DROP TABLE Widget;"),
        kind: carbon_repos::compat::MigrationKind::Additive,
        data_down: "full",
    });
    let source_path = dir.path().join(SOURCE);
    assert_eq!(
        newer.open(&mut source, &source_path).unwrap(),
        OpenVerdict::Proceed
    );
    assert_eq!(user_version(&source), newer.count());
    assert_eq!(count(&source, "Account"), 2);
}

#[test]
fn two_writers_never_expose_a_partial_file() {
    let dir = tempfile::tempdir().unwrap();
    let source = latest(dir.path());
    fill(&source);
    drop(source);
    let target = dir.path().join(TARGET);

    std::thread::scope(|scope| {
        for _ in 0..8 {
            scope.spawn(|| {
                let conn = Connection::open(dir.path().join(SOURCE)).unwrap();
                conn.busy_timeout(Duration::from_secs(30)).unwrap();
                match write_slim_copy(&conn, &target, SystemTime::now()) {
                    Ok(()) => {}
                    // Windows may refuse a rename onto a file another writer
                    // is replacing at that moment. The launcher has one
                    // writer per data folder; what matters here is that the
                    // file is always one whole copy.
                    #[cfg(windows)]
                    Err(error) if rename_refused(&error) => {}
                    Err(error) => panic!("a writer failed: {error}"),
                }
            });
        }
    });

    let copy = open_read_only(&target);
    assert_eq!(integrity(&copy), "ok");
    assert_eq!(count(&copy, "Account"), 2);
    assert_eq!(count(&copy, "Instance"), 3);
    assert!(
        !entries(dir.path())
            .iter()
            .any(|name| name.ends_with(".tmp")),
        "no temporary file is left: {:?}",
        entries(dir.path())
    );
}

/// A rename Windows refused because another handle had the file: a sharing
/// violation or access denied.
#[cfg(windows)]
fn rename_refused(error: &carbon_repos::db_error::DbError) -> bool {
    matches!(
        error,
        carbon_repos::db_error::DbError::Io(error)
            if error.kind() == std::io::ErrorKind::PermissionDenied
                || matches!(error.raw_os_error(), Some(5 | 32 | 33))
    )
}

#[test]
fn stale_temporary_files_are_removed() {
    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join(TARGET);
    std::fs::write(&target, "previous copy").unwrap();
    let stale = dir.path().join(format!("{TARGET}.99999-1.tmp"));
    std::fs::write(&stale, "left by a start that died").unwrap();
    let ours = temp_path(&target);
    std::fs::write(&ours, "written by this process").unwrap();
    let other_copy = dir.path().join("gdl_conf.backup-beta.db.99999-1.tmp");
    std::fs::write(&other_copy, "another channel's").unwrap();
    std::fs::write(dir.path().join(SOURCE), "database").unwrap();

    remove_stale_temp(&target);

    assert!(!stale.exists());
    assert!(ours.exists(), "this process's own temporary file is kept");
    assert!(other_copy.exists(), "another target's file is not touched");
    assert!(target.exists());
    assert!(dir.path().join(SOURCE).exists());
}

#[cfg(unix)]
#[test]
fn the_copy_is_readable_by_its_owner_only() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let source = latest(dir.path());
    let target = dir.path().join(TARGET);

    write_slim_copy(&source, &target, SystemTime::now()).unwrap();

    let mode = std::fs::metadata(&target).unwrap().permissions().mode();
    assert_eq!(mode & 0o777, 0o600);
}

#[cfg(unix)]
#[test]
fn a_folder_name_sqlite_cannot_be_given_exactly_is_refused() {
    use std::ffi::OsStr;
    use std::os::unix::ffi::OsStrExt;
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path().join(OsStr::from_bytes(b"data-\xff"));
    if let Err(error) = std::fs::create_dir(&data) {
        eprintln!("skipped: the filesystem refuses a name that is not UTF-8 ({error})");
        return;
    }
    // The folder a lossy conversion of the path names, so a copy written
    // through it would succeed instead of failing to open.
    let lossy = PathBuf::from(data.to_string_lossy().into_owned());
    std::fs::create_dir(&lossy).unwrap();
    let source = latest(dir.path());
    fill(&source);
    let elsewhere = dir.path().join(TARGET);
    write_slim_copy(&source, &elsewhere, SystemTime::now()).unwrap();
    let previous = std::fs::read(&elsewhere).unwrap();
    let target = data.join(TARGET);
    std::fs::write(&target, &previous).unwrap();
    let before = entries_os(&data);

    assert!(write_slim_copy(&source, &target, SystemTime::now()).is_err());

    assert_eq!(std::fs::read(&target).unwrap(), previous);
    assert_eq!(entries_os(&data), before);
    assert!(entries_os(&lossy).is_empty(), "{:?}", entries_os(&lossy));
}

#[cfg(unix)]
fn entries_os(dir: &Path) -> BTreeSet<std::ffi::OsString> {
    std::fs::read_dir(dir)
        .unwrap()
        .map(|e| e.unwrap().file_name())
        .collect()
}

/// Fills a database with a realistic amount of what a backup keeps.
fn fill_kept_rows(conn: &Connection) {
    let tx = conn.unchecked_transaction().unwrap();
    tx.execute_batch(
        "INSERT INTO InstanceGroup (id, name, groupIndex) VALUES (100, 'group', 0);
         INSERT INTO Skin (id, skin) VALUES ('s1', randomblob(4096));",
    )
    .unwrap();
    for n in 0..4 {
        tx.execute(
            "INSERT INTO Account (uuid, username, lastUsed) VALUES (?1, ?2, 0)",
            params![format!("account-{n}"), format!("player{n}")],
        )
        .unwrap();
    }
    for n in 0..300 {
        tx.execute(
            "INSERT INTO Instance (id, name, shortpath, \"index\", groupId) VALUES (?1, ?2, ?2, ?1, 100)",
            params![n + 1, format!("instance-{n}")],
        )
        .unwrap();
    }
    for n in 0..8 {
        tx.execute(
            "INSERT INTO Java (id, path, major, fullVersion, type, os, arch, vendor)
             VALUES (?1, ?2, ?3, '1.0', 'managed', 'linux', 'x86_64', 'vendor')",
            params![format!("java-{n}"), format!("/opt/java-{n}"), 8 + n],
        )
        .unwrap();
    }
    for n in 0..40 {
        tx.execute(
            "INSERT INTO FrontendPreference (key, value) VALUES (?1, 'value')",
            [format!("preference.{n}")],
        )
        .unwrap();
    }
    tx.commit().unwrap();
}

/// A cheap, repeatable byte stream: one buffer is generated and reused for
/// every row, so filling a gigabyte does not cost a gigabyte of randomness.
fn noise(len: usize) -> Vec<u8> {
    let mut state = 0x9E37_79B9_7F4A_7C15_u64;
    (0..len)
        .map(|_| {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            (state >> 24) as u8
        })
        .collect()
}

/// Inserts `total` rows in transactions of a few hundred, binding `blob` to
/// the statement's second parameter when it takes one.
fn insert_in_batches(
    conn: &Connection,
    sql: &str,
    total: usize,
    blob: Option<&[u8]>,
    key: impl Fn(usize) -> Vec<rusqlite::types::Value>,
) {
    const BATCH: usize = 250;
    let mut start = 0;
    while start < total {
        let end = (start + BATCH).min(total);
        let tx = conn.unchecked_transaction().unwrap();
        {
            let mut stmt = tx.prepare(sql).unwrap();
            for n in start..end {
                let mut values = key(n);
                if let Some(blob) = blob {
                    values.push(rusqlite::types::Value::Blob(blob.to_vec()));
                }
                stmt.execute(rusqlite::params_from_iter(values)).unwrap();
            }
        }
        tx.commit().unwrap();
        start = end;
    }
}

fn text(value: String) -> rusqlite::types::Value {
    rusqlite::types::Value::Text(value)
}

fn int(value: usize) -> rusqlite::types::Value {
    rusqlite::types::Value::Integer(value as i64)
}

fn megabytes(bytes: u64) -> String {
    format!("{:.2}", bytes as f64 / (1024.0 * 1024.0))
}

fn size_with_wal(db: &Path) -> u64 {
    let wal = PathBuf::from(format!("{}-wal", db.display()));
    std::fs::metadata(db).unwrap().len() + std::fs::metadata(wal).map_or(0, |m| m.len())
}

/// Fills the cache tables with about `cache_mb` megabytes: mostly web
/// responses of about 50 KB and images of about 20 KB, plus many small rows.
fn fill_cache_rows(conn: &Connection, cache_mb: usize) {
    let small_rows = if cache_mb >= 1024 {
        100_000
    } else {
        (cache_mb * 100).max(1_000)
    };
    let bytes = cache_mb * 1024 * 1024;
    let http_rows = bytes * 6 / 10 / 50_000;
    let image_rows = bytes * 4 / 10 / 20_000 / 5;
    let big = noise(50_000);
    let image = noise(20_000);

    conn.pragma_update(None, "foreign_keys", "OFF").unwrap();
    insert_in_batches(
        conn,
        "INSERT INTO HTTPCache (url, status_code, data) VALUES (?1, 200, ?2)",
        http_rows,
        Some(&big),
        |n| vec![text(format!("https://example.invalid/{n}"))],
    );
    insert_in_batches(
        conn,
        "INSERT INTO CurseForgeModImageCache (metadataId, url, data) VALUES (?1, 'u', ?2)",
        image_rows,
        Some(&image),
        |n| vec![text(format!("cf-{n}"))],
    );
    insert_in_batches(
        conn,
        "INSERT INTO ModrinthModImageCache (metadataId, url, data) VALUES (?1, 'u', ?2)",
        image_rows,
        Some(&image),
        |n| vec![text(format!("mr-{n}"))],
    );
    insert_in_batches(
        conn,
        "INSERT INTO LocalModImageCache (metadataId, data) VALUES (?1, ?2)",
        image_rows,
        Some(&image),
        |n| vec![text(format!("m{n}"))],
    );
    insert_in_batches(
        conn,
        "INSERT INTO CurseForgeModpackImageCache (projectId, fileId, url, data) VALUES (?1, 1, 'u', ?2)",
        image_rows,
        Some(&image),
        |n| vec![int(n)],
    );
    insert_in_batches(
        conn,
        "INSERT INTO ModrinthModpackImageCache (projectId, versionId, url, data) VALUES (?1, 'v', 'u', ?2)",
        image_rows,
        Some(&image),
        |n| vec![text(format!("p{n}"))],
    );
    insert_in_batches(
        conn,
        "INSERT INTO ModMetadata (id, murmur2, sha512, sha1, name, modloaders)
         VALUES (?1, ?2, x'00', x'00', 'a mod', 'forge')",
        small_rows,
        None,
        |n| vec![text(format!("m{n}")), int(n)],
    );
    insert_in_batches(
        conn,
        "INSERT INTO ModFileCache (id, instanceId, filename, filesize, enabled, metadataId)
         VALUES (?1, ?2, ?1 || '.jar', 1000, 1, ?3)",
        small_rows,
        None,
        |n| {
            vec![
                text(format!("f{n}")),
                int(n % 300 + 1),
                text(format!("m{n}")),
            ]
        },
    );
    conn.pragma_update(None, "foreign_keys", "ON").unwrap();
}

#[test]
#[ignore = "builds about a gigabyte; run by hand with --ignored --nocapture"]
fn timing_on_a_large_database() {
    use carbon_repos::backup::{BackupOutcome, Opener};
    use carbon_repos::database_open::OpenRequest;

    let cache_env = std::env::var("GDL_TIMING_CACHE_MB").ok();
    let cache_mb: usize = cache_env.as_deref().map_or(1024, |v| {
        v.parse().expect("GDL_TIMING_CACHE_MB is a number")
    });
    let full_size = cache_mb >= 1024;

    let dir = tempfile::tempdir().unwrap();
    let source_path = dir.path().join(SOURCE);
    let source = legacy(dir.path());
    source.pragma_update(None, "wal_autocheckpoint", 0).unwrap();
    fill_kept_rows(&source);
    fill_cache_rows(&source, cache_mb);

    // Checkpoint, then touch cache rows so part of the database is in the
    // WAL, as a start after a session finds it.
    source
        .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()))
        .unwrap();
    source
        .execute(
            "UPDATE HTTPCache SET data = randomblob(50000) WHERE rowid % 50 = 0",
            [],
        )
        .unwrap();
    source
        .execute(
            "UPDATE ModMetadata SET name = 'touched' WHERE rowid % 7 = 0",
            [],
        )
        .unwrap();

    println!(
        "source database with wal: {} MB",
        megabytes(size_with_wal(&source_path))
    );

    let copy_path = dir.path().join(TARGET);
    let started = std::time::Instant::now();
    write_slim_copy(&source, &copy_path, SystemTime::now()).unwrap();
    let copy_ms = started.elapsed().as_millis();
    let copy_size = std::fs::metadata(&copy_path).unwrap().len();
    println!(
        "slim copy: {} MB written in {copy_ms} ms",
        megabytes(copy_size)
    );

    // The copy holds every kept row and no cache row.
    let copy = open_read_only(&copy_path);
    // The source is in the older format, so a table a later migration adds is
    // in neither database.
    let present = |conn: &Connection, table: &str| -> bool {
        conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1)",
            [table],
            |r| r.get(0),
        )
        .unwrap()
    };
    for table in KEPT_TABLES.iter().filter(|t| present(&source, t)) {
        assert_eq!(count(&copy, table), count(&source, table), "{table}");
    }
    for table in ["Account", "Instance", "Java", "FrontendPreference"] {
        assert!(count(&copy, table) > 0, "{table} is empty in the source");
    }
    for table in CACHE_TABLES.iter().filter(|t| present(&copy, t)) {
        assert_eq!(count(&copy, table), 0, "{table}");
    }
    drop(copy);

    // The slim copy, put in place as the database of another start.
    let slim_dir = tempfile::tempdir().unwrap();
    let slim_path = slim_dir.path().join(SOURCE);
    std::fs::copy(&copy_path, &slim_path).unwrap();

    let (set, total) = carbon_repos::get_migrations();
    let build = Opener {
        version: "2.0.41".to_string(),
        migrations: total,
    };
    let open_forward = |path: &Path| {
        let mut conn = Connection::open(path).unwrap();
        conn.pragma_update(None, "journal_mode", "WAL").unwrap();
        let mut announce = |_| {};
        let started = std::time::Instant::now();
        let report = set
            .open_database(
                &mut conn,
                OpenRequest {
                    db_path: path,
                    this_build: build.clone(),
                    now: SystemTime::now(),
                    announce: &mut announce,
                },
            )
            .unwrap();
        (report, started.elapsed().as_millis())
    };

    let (report, big_ms) = open_forward(&source_path);
    println!(
        "forward open of the large database: {big_ms} ms, backup written: {}",
        matches!(report.backup, BackupOutcome::Written(_))
    );
    let (report, slim_ms) = open_forward(&slim_path);
    println!(
        "forward open of the slim copy: {slim_ms} ms, backup written: {}",
        matches!(report.backup, BackupOutcome::Written(_))
    );

    assert!(copy_size < 5 * 1024 * 1024, "the copy is {copy_size} bytes");
    if cache_env.is_none() || full_size {
        assert!(copy_ms < 5_000, "the copy took {copy_ms} ms");
    }
}
