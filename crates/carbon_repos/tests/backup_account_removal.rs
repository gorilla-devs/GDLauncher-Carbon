//! Removing an account from the launcher removes it from the backups beside
//! the database too, so restoring one never signs a removed account back in.

use carbon_repos::backup::{
    Channel, Scrubbed, UsableBackup, backup_path, newest_usable, remove_account,
};
use carbon_repos::schema_dump::dump_schema;
use carbon_repos::slim_copy::{taken_at, write_slim_copy};
use rusqlite::types::Value;
use rusqlite::{Connection, OpenFlags, params};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

const REMOVED: &str = "removed-account";
const KEPT: &str = "kept-account";
const TOKEN_COLUMNS: [&str; 4] = ["accessToken", "msRefreshToken", "idToken", "gdlToken"];

/// A folder holding `gdl_conf.db`, which does not exist yet.
fn temp_db() -> (tempfile::TempDir, PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("gdl_conf.db");
    (dir, path)
}

/// A fully migrated database at `path` in WAL mode, as the launcher runs it.
fn latest(path: &Path) -> Connection {
    let mut conn = Connection::open(path).unwrap();
    conn.pragma_update(None, "journal_mode", "WAL").unwrap();
    carbon_repos::get_migrations()
        .0
        .to_latest(&mut conn)
        .unwrap();
    conn
}

/// The first `count` migrations applied by hand, as an older build left them.
fn first_migrations(path: &Path, count: usize) -> Connection {
    let conn = Connection::open(path).unwrap();
    let set = carbon_repos::get_migrations().0;
    for def in &set.migrations[..count] {
        conn.execute_batch(def.up_sql).unwrap();
    }
    conn
}

/// A 64-character string that appears nowhere else in the file.
fn marker(column: &str, uuid: &str) -> String {
    format!("{column}-of-{uuid}-")
        .chars()
        .chain(std::iter::repeat('z'))
        .take(64)
        .collect()
}

fn columns(conn: &Connection, table: &str) -> Vec<String> {
    conn.prepare("SELECT name FROM pragma_table_info(?1)")
        .unwrap()
        .query_map([table], |r| r.get(0))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap()
}

/// An account with a distinctive value in every token column the schema has.
fn add_account(conn: &Connection, uuid: &str) {
    conn.execute(
        "INSERT INTO Account (uuid, username, lastUsed) VALUES (?1, ?1, 0)",
        [uuid],
    )
    .unwrap();
    let present = columns(conn, "Account");
    for column in TOKEN_COLUMNS
        .iter()
        .filter(|c| present.iter().any(|p| p == *c))
    {
        conn.execute(
            &format!("UPDATE Account SET \"{column}\" = ?1 WHERE uuid = ?2"),
            params![marker(column, uuid), uuid],
        )
        .unwrap();
    }
}

/// The settings row of a current database, pointing at `active` and `gdl`.
fn configure(conn: &Connection, active: &str, gdl: &str) {
    conn.execute(
        "INSERT OR REPLACE INTO AppConfiguration
             (id, releaseChannel, xmx, activeAccountUuid, gdlAccountUuid, gdlAccountStatus)
         VALUES (0, 'stable', 4096, ?1, ?2, x'01')",
        params![active, gdl],
    )
    .unwrap();
}

fn at(seconds: u64) -> SystemTime {
    SystemTime::UNIX_EPOCH + Duration::from_secs(1_800_000_000 + seconds)
}

fn snapshot_path(db_path: &Path) -> PathBuf {
    db_path.with_file_name("gdl_conf.pre-downgrade.db")
}

fn read_only(path: &Path) -> Connection {
    Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap()
}

/// Every row of every table, `sqlite_sequence` and `_migrations` included,
/// as `table -> rows`, each row as `column -> value`.
fn all_rows(path: &Path) -> BTreeMap<String, Vec<BTreeMap<String, Value>>> {
    let conn = read_only(path);
    let tables: Vec<String> = conn
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .unwrap()
        .query_map([], |r| r.get(0))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    tables
        .into_iter()
        .map(|table| {
            let mut stmt = conn
                .prepare(&format!("SELECT * FROM \"{table}\" ORDER BY rowid"))
                .unwrap();
            let names: Vec<String> = stmt.column_names().iter().map(|s| s.to_string()).collect();
            let rows = stmt
                .query_map([], |r| {
                    let mut row = BTreeMap::new();
                    for (index, name) in names.iter().enumerate() {
                        row.insert(name.clone(), r.get::<_, Value>(index)?);
                    }
                    Ok(row)
                })
                .unwrap()
                .collect::<Result<Vec<_>, _>>()
                .unwrap();
            (table, rows)
        })
        .collect()
}

fn text(value: &str) -> Value {
    Value::Text(value.to_string())
}

/// `before` as removing `uuid` should leave it: its Account row gone and every
/// settings column that named it emptied, the GDL status with the GDL uuid.
fn expected_after(
    mut before: BTreeMap<String, Vec<BTreeMap<String, Value>>>,
    uuid: &str,
) -> BTreeMap<String, Vec<BTreeMap<String, Value>>> {
    if let Some(accounts) = before.get_mut("Account") {
        accounts.retain(|row| row.get("uuid") != Some(&text(uuid)));
    }
    if let Some(settings) = before.get_mut("AppConfiguration") {
        for row in settings {
            if row.get("activeAccountUuid") == Some(&text(uuid)) {
                row.insert("activeAccountUuid".into(), Value::Null);
            }
            if row.get("gdlAccountUuid") == Some(&text(uuid)) {
                row.insert("gdlAccountUuid".into(), Value::Null);
                if row.contains_key("gdlAccountStatus") {
                    row.insert("gdlAccountStatus".into(), Value::Null);
                }
            }
        }
    }
    before
}

struct Facts {
    rows: BTreeMap<String, Vec<BTreeMap<String, Value>>>,
    schema: String,
    user_version: i32,
    taken_at: Option<SystemTime>,
}

fn facts(path: &Path) -> Facts {
    let conn = read_only(path);
    Facts {
        rows: all_rows(path),
        schema: dump_schema(&conn).unwrap(),
        user_version: conn
            .pragma_query_value(None, "user_version", |r| r.get(0))
            .unwrap(),
        taken_at: taken_at(path).unwrap(),
    }
}

/// The file at `path` is `before` without `uuid`, and a sound database.
fn assert_scrubbed(path: &Path, before: Facts, uuid: &str) {
    let after = facts(path);
    assert_eq!(after.taken_at, before.taken_at, "{}", path.display());
    assert_eq!(
        after.user_version,
        before.user_version,
        "{}",
        path.display()
    );
    assert_eq!(after.schema, before.schema, "{}", path.display());
    assert_eq!(
        after.rows,
        expected_after(before.rows, uuid),
        "{}",
        path.display()
    );

    let conn = read_only(path);
    let integrity: String = conn
        .query_row("PRAGMA integrity_check", [], |r| r.get(0))
        .unwrap();
    assert_eq!(integrity, "ok");
    let violations: i64 = conn
        .query_row("SELECT COUNT(*) FROM pragma_foreign_key_check", [], |r| {
            r.get(0)
        })
        .unwrap();
    assert_eq!(violations, 0);

    let bytes = std::fs::read(path).unwrap();
    for column in TOKEN_COLUMNS {
        assert!(
            !contains(&bytes, marker(column, uuid).as_bytes()),
            "{column} of the removed account is still in {}",
            path.display()
        );
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(path).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o600, "{}", path.display());
    }
}

fn contains(haystack: &[u8], needle: &[u8]) -> bool {
    haystack
        .windows(needle.len())
        .any(|window| window == needle)
}

/// Nothing but these files is beside the database: no temporary copy, no
/// journal.
fn assert_folder_holds(db_path: &Path, expected: &[&Path]) {
    let folder = db_path.parent().unwrap();
    let mut found: Vec<PathBuf> = std::fs::read_dir(folder)
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .collect();
    found.sort();
    let mut expected: Vec<PathBuf> = expected.iter().map(|p| p.to_path_buf()).collect();
    expected.sort();
    assert_eq!(found, expected);
}

/// Every file beside the database, sorted.
fn listing(db_path: &Path) -> Vec<PathBuf> {
    let mut found: Vec<PathBuf> = std::fs::read_dir(db_path.parent().unwrap())
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .collect();
    found.sort();
    found
}

/// A database at `path` that this code did not write: no date in its header.
/// `wal` leaves it in WAL mode, as a whole-file copy of a running database is.
fn undated(path: &Path, accounts: &[&str], wal: bool) {
    let source_dir = tempfile::tempdir().unwrap();
    let source_path = source_dir.path().join("gdl_conf.db");
    let conn = latest(&source_path);
    if !wal {
        conn.pragma_update(None, "journal_mode", "DELETE").unwrap();
    }
    for uuid in accounts {
        add_account(&conn, uuid);
    }
    configure(&conn, accounts[0], accounts[0]);
    drop(conn);
    std::fs::copy(&source_path, path).unwrap();
    assert!(taken_at(path).unwrap().is_none());
    let header = std::fs::read(path).unwrap();
    assert_eq!(header[18] == 2, wal, "WAL mode in the header");
}

fn live_files(db_path: &Path) -> Vec<PathBuf> {
    ["", "-wal", "-shm"]
        .iter()
        .map(|suffix| {
            let mut name = db_path.as_os_str().to_os_string();
            name.push(suffix);
            PathBuf::from(name)
        })
        .filter(|path| path.exists())
        .collect()
}

#[test]
fn the_account_and_references_to_it_are_gone_from_every_backup() {
    // CENSUS-SELFTEST: backup.removal-rewrites-holder
    let (_dir, db) = temp_db();
    let conn = latest(&db);
    add_account(&conn, REMOVED);
    add_account(&conn, KEPT);
    configure(&conn, REMOVED, REMOVED);
    conn.execute_batch(
        "INSERT INTO InstanceGroup (id, name, groupIndex) VALUES (100, 'group', 0);
         INSERT INTO Instance (id, name, shortpath, \"index\", groupId) VALUES (1, 'i1', 'i1', 0, 100);",
    )
    .unwrap();
    let stable = backup_path(&db, Channel::Stable);
    write_slim_copy(&conn, &stable, at(1)).unwrap();
    configure(&conn, KEPT, KEPT);
    let beta = backup_path(&db, Channel::Beta);
    write_slim_copy(&conn, &beta, at(2)).unwrap();
    let stable_before = facts(&stable);
    let beta_before = facts(&beta);
    assert_eq!(stable_before.rows["Account"].len(), 2);
    assert!(!stable_before.rows["_migrations"].is_empty());
    assert!(!stable_before.rows["sqlite_sequence"].is_empty());

    let outcome = remove_account(&db, REMOVED);

    assert_eq!(
        outcome,
        vec![
            (stable.clone(), Scrubbed::Rewritten),
            (beta.clone(), Scrubbed::Rewritten)
        ]
    );
    let settings = all_rows(&stable)["AppConfiguration"].clone();
    assert_eq!(settings[0]["activeAccountUuid"], Value::Null);
    assert_eq!(settings[0]["gdlAccountUuid"], Value::Null);
    assert_eq!(
        all_rows(&beta)["AppConfiguration"][0]["activeAccountUuid"],
        text(KEPT)
    );
    assert_scrubbed(&stable, stable_before, REMOVED);
    assert_scrubbed(&beta, beta_before, REMOVED);
    for path in [&stable, &beta] {
        let accounts = &all_rows(path)["Account"];
        assert_eq!(accounts.len(), 1);
        assert_eq!(accounts[0]["uuid"], text(KEPT));
    }
    assert_eq!(
        newest_usable(&carbon_repos::get_migrations().0, &db),
        Some(UsableBackup {
            path: beta.clone(),
            taken_at: at(2)
        })
    );
    drop(conn);
    let mut expected = live_files(&db);
    expected.extend([stable, beta]);
    let expected: Vec<&Path> = expected.iter().map(PathBuf::as_path).collect();
    assert_folder_holds(&db, &expected);
}

#[test]
fn the_removed_tokens_are_not_in_the_file_bytes() {
    let (_dir, db) = temp_db();
    let conn = latest(&db);
    add_account(&conn, REMOVED);
    add_account(&conn, KEPT);
    configure(&conn, KEPT, KEPT);
    let stable = backup_path(&db, Channel::Stable);
    write_slim_copy(&conn, &stable, at(1)).unwrap();
    let before = std::fs::read(&stable).unwrap();
    for column in TOKEN_COLUMNS {
        assert!(contains(&before, marker(column, REMOVED).as_bytes()));
    }

    assert_eq!(
        remove_account(&db, REMOVED),
        vec![(stable.clone(), Scrubbed::Rewritten)]
    );

    let after = std::fs::read(&stable).unwrap();
    for column in TOKEN_COLUMNS {
        assert!(
            !contains(&after, marker(column, REMOVED).as_bytes()),
            "{column}"
        );
        assert!(
            contains(&after, marker(column, KEPT).as_bytes()),
            "{column}"
        );
    }
}

#[test]
fn a_backup_without_the_account_is_left_alone() {
    // CENSUS-SELFTEST: backup.removal-leaves-others-alone
    let (_dir, db) = temp_db();
    let conn = latest(&db);
    add_account(&conn, KEPT);
    configure(&conn, KEPT, KEPT);
    let stable = backup_path(&db, Channel::Stable);
    write_slim_copy(&conn, &stable, at(1)).unwrap();
    drop(conn);
    let before = std::fs::read(&stable).unwrap();
    let files = listing(&db);

    assert_eq!(
        remove_account(&db, REMOVED),
        vec![(stable.clone(), Scrubbed::Unchanged)]
    );

    assert_eq!(std::fs::read(&stable).unwrap(), before);
    assert_eq!(listing(&db), files);
}

#[test]
fn a_backup_that_cannot_be_rewritten_is_deleted() {
    // CENSUS-SELFTEST: backup.removal-deletes-unrewritable
    let (_dir, db) = temp_db();
    let conn = latest(&db);
    add_account(&conn, REMOVED);
    configure(&conn, REMOVED, REMOVED);
    // A copy cut short: its header still says when it was taken, its tables
    // can no longer be read.
    let stable = backup_path(&db, Channel::Stable);
    write_slim_copy(&conn, &stable, at(1)).unwrap();
    let bytes = std::fs::read(&stable).unwrap();
    std::fs::write(&stable, &bytes[..bytes.len() / 3]).unwrap();
    assert!(taken_at(&stable).unwrap().is_some());
    // A database holding the account that this code did not write: it does
    // not say when it was taken, so it cannot be written back as a backup.
    let beta = backup_path(&db, Channel::Beta);
    conn.execute("VACUUM INTO ?1", [beta.to_str().unwrap()])
        .unwrap();
    assert!(taken_at(&beta).unwrap().is_none());

    assert_eq!(
        remove_account(&db, REMOVED),
        vec![
            (stable.clone(), Scrubbed::Deleted),
            (beta.clone(), Scrubbed::Deleted)
        ]
    );

    assert!(!stable.exists());
    assert!(!beta.exists());
    drop(conn);
    let expected = live_files(&db);
    let expected: Vec<&Path> = expected.iter().map(PathBuf::as_path).collect();
    assert_folder_holds(&db, &expected);
}

#[test]
fn a_file_that_is_not_a_database_does_not_stop_the_others() {
    let (_dir, db) = temp_db();
    let conn = latest(&db);
    add_account(&conn, REMOVED);
    configure(&conn, REMOVED, REMOVED);
    let stable = backup_path(&db, Channel::Stable);
    std::fs::write(&stable, "not a database ".repeat(500)).unwrap();
    let beta = backup_path(&db, Channel::Beta);
    write_slim_copy(&conn, &beta, at(2)).unwrap();
    let alpha = backup_path(&db, Channel::Alpha);
    std::fs::write(&alpha, b"").unwrap();
    let snapshot = backup_path(&db, Channel::Snapshot);
    write_slim_copy(&conn, &snapshot, at(4)).unwrap();
    let beta_before = facts(&beta);
    let snapshot_before = facts(&snapshot);

    assert_eq!(
        remove_account(&db, REMOVED),
        vec![
            (stable.clone(), Scrubbed::Deleted),
            (beta.clone(), Scrubbed::Rewritten),
            (alpha.clone(), Scrubbed::Deleted),
            (snapshot.clone(), Scrubbed::Rewritten),
        ]
    );

    assert!(!stable.exists());
    assert!(!alpha.exists());
    assert_scrubbed(&beta, beta_before, REMOVED);
    assert_scrubbed(&snapshot, snapshot_before, REMOVED);
    drop(conn);
    let mut expected = live_files(&db);
    expected.extend([beta, snapshot]);
    let expected: Vec<&Path> = expected.iter().map(PathBuf::as_path).collect();
    assert_folder_holds(&db, &expected);
}

#[test]
fn a_file_that_cannot_be_removed_is_left_out_and_the_others_are_still_done() {
    let (_dir, db) = temp_db();
    let conn = latest(&db);
    add_account(&conn, REMOVED);
    configure(&conn, REMOVED, REMOVED);
    let stable = backup_path(&db, Channel::Stable);
    std::fs::create_dir(&stable).unwrap();
    let beta = backup_path(&db, Channel::Beta);
    write_slim_copy(&conn, &beta, at(2)).unwrap();

    assert_eq!(
        remove_account(&db, REMOVED),
        vec![(beta.clone(), Scrubbed::Rewritten)]
    );

    assert!(stable.is_dir());
}

#[test]
fn the_pre_downgrade_snapshot_is_scrubbed_too() {
    let (_dir, db) = temp_db();
    let conn = latest(&db);
    add_account(&conn, REMOVED);
    add_account(&conn, KEPT);
    configure(&conn, REMOVED, KEPT);
    let snapshot = snapshot_path(&db);
    write_slim_copy(&conn, &snapshot, at(5)).unwrap();
    let before = facts(&snapshot);

    assert_eq!(
        remove_account(&db, REMOVED),
        vec![(snapshot.clone(), Scrubbed::Rewritten)]
    );

    assert_scrubbed(&snapshot, before, REMOVED);
    assert_eq!(
        all_rows(&snapshot)["AppConfiguration"][0]["gdlAccountUuid"],
        text(KEPT)
    );
}

#[test]
fn an_older_format_backup_is_handled() {
    let (dir, db) = temp_db();
    // The format 2.0.40 left: every column of today's Account and settings
    // but no record of the migrations.
    let at_25 = first_migrations(&dir.path().join("older-25.db"), 25);
    add_account(&at_25, REMOVED);
    add_account(&at_25, KEPT);
    configure(&at_25, REMOVED, REMOVED);
    let stable = backup_path(&db, Channel::Stable);
    write_slim_copy(&at_25, &stable, at(1)).unwrap();
    // Before GDL accounts: no gdlAccountUuid, no gdlToken, and a settings
    // column that does not reference Account yet.
    let at_11 = first_migrations(&dir.path().join("older-11.db"), 11);
    assert!(!columns(&at_11, "AppConfiguration").contains(&"gdlAccountUuid".to_string()));
    assert!(!columns(&at_11, "Account").contains(&"gdlToken".to_string()));
    add_account(&at_11, REMOVED);
    add_account(&at_11, KEPT);
    at_11
        .execute(
            "INSERT INTO AppConfiguration
                 (id, releaseChannel, xmx, activeAccountUuid, randomUserUuid, secret, metricsEnabledLastUpdate)
             VALUES (0, 'stable', 4096, ?1, 'random', x'01', 0)",
            [REMOVED],
        )
        .unwrap();
    let beta = backup_path(&db, Channel::Beta);
    write_slim_copy(&at_11, &beta, at(2)).unwrap();
    let stable_before = facts(&stable);
    let beta_before = facts(&beta);

    assert_eq!(
        remove_account(&db, REMOVED),
        vec![
            (stable.clone(), Scrubbed::Rewritten),
            (beta.clone(), Scrubbed::Rewritten)
        ]
    );

    assert_scrubbed(&stable, stable_before, REMOVED);
    assert_scrubbed(&beta, beta_before, REMOVED);
    assert_eq!(
        all_rows(&beta)["AppConfiguration"][0]["activeAccountUuid"],
        Value::Null
    );
}

#[test]
fn a_backup_without_an_account_table_is_left_alone() {
    let (dir, db) = temp_db();
    let source = Connection::open(dir.path().join("other.db")).unwrap();
    source
        .execute_batch("CREATE TABLE Note (id INTEGER PRIMARY KEY, body TEXT); INSERT INTO Note (body) VALUES ('removed-account');")
        .unwrap();
    let stable = backup_path(&db, Channel::Stable);
    write_slim_copy(&source, &stable, at(1)).unwrap();
    drop(source);
    let before = std::fs::read(&stable).unwrap();
    let files = listing(&db);

    assert_eq!(
        remove_account(&db, REMOVED),
        vec![(stable.clone(), Scrubbed::Unchanged)]
    );

    assert_eq!(std::fs::read(&stable).unwrap(), before);
    assert_eq!(listing(&db), files);
}

#[test]
fn with_no_backups_nothing_is_touched() {
    let (_dir, db) = temp_db();
    let conn = latest(&db);
    add_account(&conn, REMOVED);
    drop(conn);
    let files = live_files(&db);
    let before: Vec<Vec<u8>> = files.iter().map(|f| std::fs::read(f).unwrap()).collect();

    assert_eq!(remove_account(&db, REMOVED), vec![]);

    let after: Vec<Vec<u8>> = files.iter().map(|f| std::fs::read(f).unwrap()).collect();
    assert_eq!(after, before);
    let expected: Vec<&Path> = files.iter().map(PathBuf::as_path).collect();
    assert_folder_holds(&db, &expected);
}

#[test]
fn an_undated_database_without_the_account_is_left_alone() {
    let (_dir, db) = temp_db();
    let snapshot = snapshot_path(&db);
    undated(&snapshot, &[KEPT], false);
    let before = std::fs::read(&snapshot).unwrap();
    let files = listing(&db);

    assert_eq!(
        remove_account(&db, REMOVED),
        vec![(snapshot.clone(), Scrubbed::Unchanged)]
    );

    assert_eq!(std::fs::read(&snapshot).unwrap(), before);
    assert_eq!(listing(&db), files);
}

#[test]
fn an_undated_wal_database_without_the_account_is_left_alone() {
    let (_dir, db) = temp_db();
    let snapshot = snapshot_path(&db);
    undated(&snapshot, &[KEPT], true);
    let before = std::fs::read(&snapshot).unwrap();
    let files = listing(&db);

    assert_eq!(
        remove_account(&db, REMOVED),
        vec![(snapshot.clone(), Scrubbed::Unchanged)]
    );

    assert_eq!(std::fs::read(&snapshot).unwrap(), before);
    assert_eq!(listing(&db), files);
}

#[test]
fn an_undated_wal_database_with_the_account_is_deleted() {
    let (_dir, db) = temp_db();
    let snapshot = snapshot_path(&db);
    undated(&snapshot, &[REMOVED, KEPT], true);

    assert_eq!(
        remove_account(&db, REMOVED),
        vec![(snapshot.clone(), Scrubbed::Deleted)]
    );

    assert_eq!(listing(&db), Vec::<PathBuf>::new());
}

#[test]
fn a_folder_name_with_uri_characters_is_read_as_it_is() {
    let dir = tempfile::tempdir().unwrap();
    let folder = dir.path().join("odd ?#%20 name");
    std::fs::create_dir(&folder).unwrap();
    let db = folder.join("gdl_conf.db");
    let conn = latest(&db);
    add_account(&conn, REMOVED);
    add_account(&conn, KEPT);
    configure(&conn, KEPT, KEPT);
    let stable = backup_path(&db, Channel::Stable);
    write_slim_copy(&conn, &stable, at(1)).unwrap();
    let before = facts(&stable);

    assert_eq!(
        remove_account(&db, REMOVED),
        vec![(stable.clone(), Scrubbed::Rewritten)]
    );

    assert_scrubbed(&stable, before, REMOVED);
    assert_eq!(
        remove_account(&db, REMOVED),
        vec![(stable.clone(), Scrubbed::Unchanged)]
    );
}

#[cfg(unix)]
#[test]
fn a_backup_in_a_folder_whose_name_is_not_unicode_is_still_read() {
    use std::os::unix::ffi::OsStrExt;
    let dir = tempfile::tempdir().unwrap();
    let folder = dir
        .path()
        .join(std::ffi::OsStr::from_bytes(b"not unicode \xff"));
    if std::fs::create_dir(&folder).is_err() {
        // Some file systems refuse such a name; nothing to check there.
        return;
    }
    let db = folder.join("gdl_conf.db");
    // Written elsewhere: a copy is only written under a name SQLite can be
    // given exactly.
    let source = dir.path().join("source.db");
    let conn = latest(&source);
    add_account(&conn, KEPT);
    configure(&conn, KEPT, KEPT);
    let written = dir.path().join("written.db");
    write_slim_copy(&conn, &written, at(1)).unwrap();
    let stable = backup_path(&db, Channel::Stable);
    std::fs::rename(&written, &stable).unwrap();
    let before = std::fs::read(&stable).unwrap();
    let files = listing(&db);

    assert_eq!(
        remove_account(&db, REMOVED),
        vec![(stable.clone(), Scrubbed::Unchanged)]
    );

    assert_eq!(std::fs::read(&stable).unwrap(), before);
    assert_eq!(listing(&db), files);
}
