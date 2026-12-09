//! The one sequence through which a build opens its database: look, back up,
//! convert, migrate, then record the build or name a backup it can open.

use carbon_repos::backup::{
    BackupOutcome, Channel, Opener, UsableBackup, backup_path, read_last_opener, write_last_opener,
};
use carbon_repos::compat::{
    MigrationDef, MigrationKind, MigrationSet, OpenPlan, OpenVerdict, RefusalKind,
};
use carbon_repos::database_open::{OpenReport, OpenRequest, OpenStep};
use carbon_repos::slim_copy::{temp_path, write_slim_copy};
use rusqlite::{Connection, OpenFlags, params};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

/// The real floor list (the first 25 historical migrations), the "old binary".
fn base() -> MigrationSet {
    let mut set = carbon_repos::get_migrations().0;
    assert!(set.migrations.len() >= 25);
    set.migrations.truncate(25);
    set
}

/// Clones a set and appends synthetic migrations, the "new binary".
fn extend(base: &MigrationSet, extra: &[MigrationDef]) -> MigrationSet {
    let mut migrations = base.migrations.clone();
    migrations.extend_from_slice(extra);
    MigrationSet { migrations }
}

const BASE: i32 = 25;

const ADD_WIDGET: MigrationDef = MigrationDef {
    name: "26_add_widget",
    up_sql: "CREATE TABLE Widget (id INTEGER PRIMARY KEY, label TEXT);",
    down_sql: Some("DROP TABLE Widget;"),
    kind: MigrationKind::Additive,
    data_down: "full",
};

const DROP_WIDGET_LABEL: MigrationDef = MigrationDef {
    name: "27_drop_widget_label",
    up_sql: "CREATE TABLE Widget_new (id INTEGER PRIMARY KEY);\
             INSERT INTO Widget_new (id) SELECT id FROM Widget;\
             DROP TABLE Widget;\
             ALTER TABLE Widget_new RENAME TO Widget;",
    down_sql: Some(
        "DROP TABLE Widget;\
         CREATE TABLE Widget (id INTEGER PRIMARY KEY, label TEXT);",
    ),
    kind: MigrationKind::Breaking,
    data_down: "full",
};

/// A breaking migration whose stored undo script fails.
const BAD_DOWN: MigrationDef = MigrationDef {
    name: "26_bad_down",
    up_sql: "CREATE TABLE Gizmo (id INTEGER PRIMARY KEY);",
    down_sql: Some("THIS IS NOT VALID SQL;"),
    kind: MigrationKind::Breaking,
    data_down: "full",
};

/// A folder holding `gdl_conf.db`, which does not exist yet.
fn temp_db() -> (tempfile::TempDir, PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("gdl_conf.db");
    (dir, path)
}

/// A database at `path` migrated by `set`, in WAL mode as the launcher runs it.
fn migrated(path: &Path, set: &MigrationSet) -> Connection {
    let mut conn = Connection::open(path).unwrap();
    conn.pragma_update(None, "journal_mode", "WAL").unwrap();
    set.to_latest(&mut conn).unwrap();
    conn
}

/// The 2.0.40 shape: the first 25 migrations applied, Prisma's completed
/// history beside them, no `_migrations` table and `user_version` 0.
fn legacy(path: &Path) {
    let set = base();
    let conn = Connection::open(path).unwrap();
    conn.pragma_update(None, "journal_mode", "WAL").unwrap();
    for def in &set.migrations {
        conn.execute_batch(def.up_sql).unwrap();
    }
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
    for (index, def) in set.migrations.iter().enumerate() {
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
}

fn opener(version: &str, migrations: i32) -> Opener {
    Opener {
        version: version.to_string(),
        migrations,
    }
}

fn at(seconds: u64) -> SystemTime {
    SystemTime::UNIX_EPOCH + Duration::from_secs(1_800_000_000 + seconds)
}

fn open_read_only(path: &Path) -> Connection {
    Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap()
}

fn user_version_of(path: &Path) -> i32 {
    open_read_only(path)
        .pragma_query_value(None, "user_version", |r| r.get(0))
        .unwrap()
}

fn has_table(conn: &Connection, name: &str) -> bool {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1)",
        [name],
        |r| r.get(0),
    )
    .unwrap()
}

fn count(conn: &Connection, table: &str) -> i64 {
    conn.query_row(&format!("SELECT COUNT(*) FROM \"{table}\""), [], |r| {
        r.get(0)
    })
    .unwrap()
}

/// Opens the database at `path` as `build` of `set` would at `now`, in WAL
/// mode as the launcher does, and returns the report with every step the
/// sequence announced. The connection is closed before returning.
fn open_as(
    set: &MigrationSet,
    build: &Opener,
    path: &Path,
    now: SystemTime,
) -> (OpenReport, Vec<OpenStep>) {
    open_watching(set, build, path, now, |_| {})
}

/// [`open_as`], running `watch` at the moment each step is announced.
fn open_watching(
    set: &MigrationSet,
    build: &Opener,
    path: &Path,
    now: SystemTime,
    mut watch: impl FnMut(OpenStep),
) -> (OpenReport, Vec<OpenStep>) {
    let mut conn = Connection::open(path).unwrap();
    conn.pragma_update(None, "journal_mode", "WAL").unwrap();
    let mut steps = Vec::new();
    let mut announce = |step: OpenStep| {
        watch(step);
        steps.push(step);
    };
    let report = set
        .open_database(
            &mut conn,
            OpenRequest {
                db_path: path,
                this_build: build.clone(),
                now,
                announce: &mut announce,
            },
        )
        .unwrap();
    drop(conn);
    (report, steps)
}

/// A backup of a database `build` makes, written for `channel` beside `db_path`.
fn backup_of(
    db_path: &Path,
    channel: Channel,
    taken: SystemTime,
    build: impl Fn(&Path) -> Connection,
) {
    let source_dir = tempfile::tempdir().unwrap();
    let conn = build(&source_dir.path().join("gdl_conf.db"));
    write_slim_copy(&conn, &backup_path(db_path, channel), taken).unwrap();
}

fn usable(db_path: &Path, channel: Channel, taken: SystemTime) -> Option<UsableBackup> {
    Some(UsableBackup {
        path: backup_path(db_path, channel),
        taken_at: taken,
    })
}

#[test]
fn an_update_announces_backs_up_then_migrates() {
    let (_d, path) = temp_db();
    drop(migrated(&path, &base()));
    let stable = backup_path(&path, Channel::Stable);
    let newer = extend(&base(), &[ADD_WIDGET]);

    let mut seen = Vec::new();
    let (report, steps) = open_watching(&newer, &opener("2.2.0", BASE + 1), &path, at(0), |_| {
        seen.push((stable.exists(), user_version_of(&path)));
    });

    assert_eq!(steps, vec![OpenStep::UpdatingData]);
    assert_eq!(
        seen,
        vec![(false, BASE)],
        "announced before the backup and before any migration"
    );
    assert_eq!(report.plan, OpenPlan::Forward { from: BASE });
    assert_eq!(report.backup, BackupOutcome::Written(stable.clone()));
    assert_eq!(report.verdict, OpenVerdict::Proceed);
    assert_eq!(report.offer, None);
    assert_eq!(user_version_of(&stable), BASE);
    assert_eq!(user_version_of(&path), BASE + 1);
}

#[test]
fn a_legacy_database_is_backed_up_before_it_is_converted() {
    let (_d, path) = temp_db();
    legacy(&path);

    let (report, steps) = open_as(&base(), &opener("2.1.0", BASE), &path, at(0));

    assert_eq!(report.plan, OpenPlan::Legacy);
    assert_eq!(steps, vec![OpenStep::UpdatingData]);
    let stable = backup_path(&path, Channel::Stable);
    assert_eq!(report.backup, BackupOutcome::Written(stable.clone()));
    assert_eq!(report.verdict, OpenVerdict::Proceed);
    assert!(has_table(&open_read_only(&stable), "_prisma_migrations"));
    let conn = open_read_only(&path);
    assert!(!has_table(&conn, "_prisma_migrations"));
    assert_eq!(
        conn.pragma_query_value(None, "user_version", |r| r.get::<_, i32>(0))
            .unwrap(),
        BASE
    );
}

#[test]
fn a_current_database_on_the_same_channel_does_nothing_extra() {
    let (_d, path) = temp_db();
    let build = opener("2.1.0", BASE);
    {
        let conn = migrated(&path, &base());
        write_last_opener(&conn, &build).unwrap();
    }

    let (report, steps) = open_as(&base(), &build, &path, at(0));

    assert!(steps.is_empty(), "nothing to announce, got {steps:?}");
    assert_eq!(report.plan, OpenPlan::Current);
    assert_eq!(report.backup, BackupOutcome::NotNeeded);
    assert_eq!(report.verdict, OpenVerdict::Proceed);
    assert_eq!(report.offer, None);
    assert!(!backup_path(&path, Channel::Stable).exists());
}

#[test]
fn a_clean_open_records_this_build_as_the_last_opener() {
    // Going forward: Proceed.
    let (_d, path) = temp_db();
    drop(migrated(&path, &base()));
    let newer = opener("2.2.0", BASE + 1);
    let (report, _) = open_as(&extend(&base(), &[ADD_WIDGET]), &newer, &path, at(0));
    assert_eq!(report.verdict, OpenVerdict::Proceed);
    assert_eq!(read_last_opener(&open_read_only(&path)), Some(newer));

    // Stepping back with undo scripts: Downgraded.
    let (_d, path) = temp_db();
    {
        let conn = migrated(&path, &extend(&base(), &[ADD_WIDGET, DROP_WIDGET_LABEL]));
        write_last_opener(&conn, &opener("2.2.0-beta.1", BASE + 2)).unwrap();
    }
    let older = opener("2.1.0", BASE);
    let (report, _) = open_as(&base(), &older, &path, at(0));
    assert_eq!(report.verdict, OpenVerdict::Downgraded);
    assert_eq!(read_last_opener(&open_read_only(&path)), Some(older));
}

/// A database this build of `base()` refuses, with `previous` recorded as its
/// last opener; every connection is closed when it returns.
fn refused(path: &Path, case: &str, previous: &Opener) {
    let conn = match case {
        "missing metadata" => {
            let conn = migrated(path, &base());
            conn.execute_batch("CREATE TABLE Orphan (id INTEGER PRIMARY KEY);")
                .unwrap();
            conn.pragma_update(None, "user_version", BASE + 1).unwrap();
            conn
        }
        "diverged" => {
            let conn = migrated(path, &base());
            conn.execute(
                "UPDATE _migrations SET checksum = 'deadbeef' WHERE version = 3",
                [],
            )
            .unwrap();
            conn
        }
        "failing undo" => migrated(path, &extend(&base(), &[BAD_DOWN])),
        other => panic!("unknown case {other}"),
    };
    write_last_opener(&conn, previous).unwrap();
}

#[test]
fn a_refused_open_records_nothing_and_offers_the_usable_backup() {
    for (case, verdict) in [
        (
            "missing metadata",
            OpenVerdict::Refuse(RefusalKind::BackwardsMigration),
        ),
        (
            "diverged",
            OpenVerdict::Refuse(RefusalKind::Diverged { version: 3 }),
        ),
        (
            "failing undo",
            OpenVerdict::Refuse(RefusalKind::DowngradeFailed),
        ),
    ] {
        let (_d, path) = temp_db();
        let previous = opener("2.2.0-beta.1", BASE + 1);
        refused(&path, case, &previous);
        backup_of(&path, Channel::Stable, at(100), |p| migrated(p, &base()));
        let before = std::fs::read(&path).unwrap();

        let (report, _) = open_as(&base(), &opener("2.1.0", BASE), &path, at(500));

        assert_eq!(report.verdict, verdict, "{case}");
        assert_eq!(
            report.offer,
            usable(&path, Channel::Stable, at(100)),
            "{case}"
        );
        assert_eq!(
            read_last_opener(&open_read_only(&path)),
            Some(previous),
            "{case}"
        );
        assert_eq!(std::fs::read(&path).unwrap(), before, "{case}");
    }
}

#[test]
fn a_refusal_without_a_backup_offers_nothing() {
    let (_d, path) = temp_db();
    refused(&path, "diverged", &opener("2.1.0", BASE));

    let (report, _) = open_as(&base(), &opener("2.1.0", BASE), &path, at(0));

    assert_eq!(
        report.verdict,
        OpenVerdict::Refuse(RefusalKind::Diverged { version: 3 })
    );
    assert_eq!(report.offer, None);
}

#[test]
fn a_backup_failure_does_not_stop_the_open() {
    let (_d, path) = temp_db();
    drop(migrated(&path, &base()));
    // The open runs on this thread, so this is the name its copy is written to.
    std::fs::create_dir(temp_path(&backup_path(&path, Channel::Stable))).unwrap();

    let (report, _) = open_as(
        &extend(&base(), &[ADD_WIDGET]),
        &opener("2.2.0", BASE + 1),
        &path,
        at(0),
    );

    assert!(
        matches!(report.backup, BackupOutcome::Failed(_)),
        "backup {:?}",
        report.backup
    );
    assert_eq!(report.verdict, OpenVerdict::Proceed);
    assert_eq!(user_version_of(&path), BASE + 1);
}

#[test]
fn undo_scripts_are_announced_and_snapshot_is_slim() {
    let (_d, path) = temp_db();
    {
        let conn = migrated(&path, &extend(&base(), &[ADD_WIDGET, DROP_WIDGET_LABEL]));
        conn.execute_batch(
            "INSERT INTO HTTPCache (url, status_code, data) VALUES ('https://example.invalid', 200, x'00');
             INSERT INTO InstanceGroup (name, groupIndex) VALUES ('kept', 0);",
        )
        .unwrap();
    }

    let (report, steps) = open_as(&base(), &opener("2.1.0", BASE), &path, at(0));

    assert_eq!(report.plan, OpenPlan::AheadBreaking);
    assert_eq!(steps, vec![OpenStep::UpdatingData]);
    assert_eq!(report.verdict, OpenVerdict::Downgraded);
    let snapshot = path.with_file_name("gdl_conf.pre-downgrade.db");
    let conn = open_read_only(&snapshot);
    assert_eq!(
        conn.pragma_query_value(None, "user_version", |r| r.get::<_, i32>(0))
            .unwrap(),
        BASE + 2
    );
    assert_eq!(count(&conn, "HTTPCache"), 0, "cache rows are left out");
    assert_eq!(count(&conn, "InstanceGroup"), 1);
}

#[test]
fn a_copy_before_undo_scripts_that_cannot_be_written_refuses_and_offers_the_backup() {
    // CENSUS-SELFTEST: compat.downgrade-snapshot-unwritable
    for with_backup in [true, false] {
        let (_d, path) = temp_db();
        {
            let conn = migrated(&path, &extend(&base(), &[ADD_WIDGET, DROP_WIDGET_LABEL]));
            write_last_opener(&conn, &opener("2.2.0-beta.1", BASE + 2)).unwrap();
        }
        // A folder that is not empty at the copy's name: the rename onto it fails.
        let snapshot = path.with_file_name("gdl_conf.pre-downgrade.db");
        std::fs::create_dir(&snapshot).unwrap();
        std::fs::write(snapshot.join("inside"), b"x").unwrap();
        if with_backup {
            backup_of(&path, Channel::Stable, at(100), |p| migrated(p, &base()));
        }
        let before = std::fs::read(&path).unwrap();

        // The undo scripts of these migrations work, so a down-run would have
        // stepped the database back to this build's version.
        let (report, _) = open_as(&base(), &opener("2.1.0", BASE), &path, at(500));

        assert_eq!(
            report.verdict,
            OpenVerdict::Refuse(RefusalKind::DowngradeFailed),
            "backup {with_backup}"
        );
        assert_eq!(
            report.offer,
            if with_backup {
                usable(&path, Channel::Stable, at(100))
            } else {
                None
            }
        );
        assert_eq!(user_version_of(&path), BASE + 2, "no undo script ran");
        let ahead: i64 = open_read_only(&path)
            .query_row(
                "SELECT COUNT(*) FROM _migrations WHERE version > ?1",
                [BASE],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(ahead, 2, "the newer migrations are still recorded");
        assert_eq!(
            std::fs::read(&path).unwrap(),
            before,
            "backup {with_backup}"
        );
        assert!(snapshot.join("inside").is_file());
    }
}

#[test]
fn a_leftover_temporary_copy_of_the_pre_downgrade_file_is_removed_on_open() {
    let (dir, path) = temp_db();
    let build = opener("2.1.0", BASE);
    {
        let conn = migrated(&path, &base());
        write_last_opener(&conn, &build).unwrap();
    }
    let snapshot = path.with_file_name("gdl_conf.pre-downgrade.db");
    let stale = dir.path().join("gdl_conf.pre-downgrade.db.99999-1.tmp");
    let stale_journal = dir
        .path()
        .join("gdl_conf.pre-downgrade.db.99999-1.tmp-journal");
    std::fs::write(&stale, b"tokens a crash left").unwrap();
    std::fs::write(&stale_journal, b"journal").unwrap();
    // The open runs on this thread, so this is the name it would write to.
    let ours = temp_path(&snapshot);
    std::fs::write(&ours, b"being written by this process").unwrap();

    let (report, _) = open_as(&base(), &build, &path, at(0));

    assert_eq!(report.verdict, OpenVerdict::Proceed);
    assert!(!stale.exists());
    assert!(!stale_journal.exists());
    assert!(ours.exists(), "this process's own temporary file is kept");
}

#[test]
fn a_down_run_works_while_another_connection_reads() {
    let (_d, path) = temp_db();
    let mut conn = migrated(&path, &base());
    // A reader whose view predates the newer build's writes.
    let reader = Connection::open(&path).unwrap();
    reader
        .execute_batch("BEGIN; SELECT COUNT(*) FROM _migrations;")
        .unwrap();
    extend(&base(), &[ADD_WIDGET, DROP_WIDGET_LABEL])
        .to_latest(&mut conn)
        .unwrap();
    drop(conn);

    let (report, _) = open_as(&base(), &opener("2.1.0", BASE), &path, at(0));

    assert_eq!(report.verdict, OpenVerdict::Downgraded);
    reader.execute_batch("COMMIT;").unwrap();
    assert_eq!(user_version_of(&path), BASE);
}

/// A migration of a newer build that this build has no undo script for.
const NEWER_WITHOUT_UNDO: MigrationDef = MigrationDef {
    name: "99_newer_without_undo",
    up_sql: "CREATE TABLE Sprocket (id INTEGER PRIMARY KEY);",
    down_sql: None,
    kind: MigrationKind::Breaking,
    data_down: "full",
};

/// The rows a user would miss, by the columns every version has.
fn kept_rows(path: &Path) -> Vec<Vec<rusqlite::types::Value>> {
    let conn = open_read_only(path);
    let mut all = Vec::new();
    for sql in [
        "SELECT uuid, username FROM Account ORDER BY uuid",
        "SELECT id, name, groupIndex FROM InstanceGroup ORDER BY id",
        "SELECT id, name, shortpath, groupId FROM Instance ORDER BY id",
    ] {
        let mut stmt = conn.prepare(sql).unwrap();
        let width = stmt.column_count();
        let rows: Vec<Vec<rusqlite::types::Value>> = stmt
            .query_map([], |r| (0..width).map(|i| r.get(i)).collect())
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert!(!rows.is_empty(), "{sql}");
        all.extend(rows);
    }
    all
}

#[test]
fn a_2_0_40_database_is_backed_up_refused_by_a_newer_format_then_restored_and_opened() {
    let (dir, path) = temp_db();
    let this = carbon_repos::get_migrations().0;
    let build = opener("2.1.0", this.count());
    legacy(&path);
    {
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch(
            "INSERT INTO Account (uuid, username, lastUsed) VALUES ('a1', 'one', 0), ('a2', 'two', 0);
             INSERT INTO InstanceGroup (id, name, groupIndex) VALUES (100, 'group', 0);
             INSERT INTO Instance (id, name, shortpath, \"index\", groupId) VALUES
                 (1, 'i1', 'i1', 0, 100), (2, 'i2', 'i2', 1, 100);",
        )
        .unwrap();
    }
    let original = kept_rows(&path);

    // This build opens the 2.0.40 database: the backup is the database as
    // 2.0.40 left it, then the history is converted and migrated.
    let (report, _) = open_as(&this, &build, &path, at(0));
    let stable = backup_path(&path, Channel::Stable);
    assert_eq!(report.plan, OpenPlan::Legacy);
    assert_eq!(report.backup, BackupOutcome::Written(stable.clone()));
    assert_eq!(report.verdict, OpenVerdict::Proceed);
    assert!(has_table(&open_read_only(&stable), "_prisma_migrations"));
    assert_eq!(user_version_of(&stable), 0);
    assert_eq!(user_version_of(&path), this.count());

    // A newer build adds a breaking migration this build cannot undo.
    {
        let mut conn = Connection::open(&path).unwrap();
        extend(&this, &[NEWER_WITHOUT_UNDO])
            .to_latest(&mut conn)
            .unwrap();
    }

    // Back on this build: refused, with the backup offered.
    let (report, _) = open_as(&this, &build, &path, at(10));
    assert_eq!(
        report.verdict,
        OpenVerdict::Refuse(RefusalKind::DowngradeFailed)
    );
    assert_eq!(report.offer, usable(&path, Channel::Stable, at(0)));

    // What a restore does: the backup becomes the database.
    for name in ["gdl_conf.db", "gdl_conf.db-wal", "gdl_conf.db-shm"] {
        let file = dir.path().join(name);
        if file.exists() {
            std::fs::remove_file(file).unwrap();
        }
    }
    std::fs::copy(&stable, &path).unwrap();

    // It converts and migrates again, and opens cleanly with every row.
    let (report, _) = open_as(&this, &build, &path, at(20));
    assert_eq!(report.plan, OpenPlan::Legacy);
    assert_eq!(report.verdict, OpenVerdict::Proceed);
    assert_eq!(report.offer, None);
    assert_eq!(user_version_of(&path), this.count());
    assert!(!has_table(&open_read_only(&path), "_prisma_migrations"));
    assert!(!has_table(&open_read_only(&path), "Sprocket"));
    assert_eq!(kept_rows(&path), original);
}

/// Starts that ran out of space part way through an update leave the
/// database part updated, and no start of the new build ever succeeded.
/// The first good start used to copy that half-updated database over the
/// backup taken before the update, the only copy 2.0.40 could open.
#[test]
fn a_half_updated_database_never_replaces_the_backup_from_before_the_update() {
    let (_d, path) = temp_db();
    backup_of(&path, Channel::Stable, at(1), |p| migrated(p, &base()));
    let stable = backup_path(&path, Channel::Stable);
    let before = std::fs::read(&stable).unwrap();
    // One step of the update went through, then the start failed.
    drop(migrated(&path, &extend(&base(), &[ADD_WIDGET])));

    let (report, _) = open_as(
        &extend(&base(), &[ADD_WIDGET, DROP_WIDGET_LABEL]),
        &opener("2.2.0", BASE + 2),
        &path,
        at(2),
    );

    assert_eq!(report.backup, BackupOutcome::KeptExisting(stable.clone()));
    assert_eq!(std::fs::read(&stable).unwrap(), before);
    assert_eq!(report.verdict, OpenVerdict::Proceed);
    assert_eq!(user_version_of(&path), BASE + 2);
}

/// A database in the format its backup holds (2.0.40 used again after the
/// backup was restored, say) still gets a fresh backup.
#[test]
fn a_backup_of_the_same_format_is_taken_again() {
    let (_d, path) = temp_db();
    backup_of(&path, Channel::Stable, at(1), |p| migrated(p, &base()));
    drop(migrated(&path, &base()));

    let (report, _) = open_as(
        &extend(&base(), &[ADD_WIDGET]),
        &opener("2.2.0", BASE + 1),
        &path,
        at(2),
    );

    let stable = backup_path(&path, Channel::Stable);
    assert_eq!(report.backup, BackupOutcome::Written(stable.clone()));
    assert_eq!(
        carbon_repos::slim_copy::taken_at(&stable).unwrap(),
        Some(at(2))
    );
}
