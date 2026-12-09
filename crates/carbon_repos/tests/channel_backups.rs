//! One backup of the database per release channel: when it is taken, where it
//! lives, and which one a build can open.

use carbon_repos::backup::{
    BackupOutcome, Channel, LAST_OPENER_KEY, Opener, RESTORED_MARKER, UsableBackup, back_up_before,
    backup_path, newest_usable, read_last_opener, write_last_opener,
};
use carbon_repos::compat::{MigrationDef, MigrationKind, MigrationSet, OpenPlan};
use carbon_repos::slim_copy::{temp_path, write_slim_copy};
use rusqlite::{Connection, OpenFlags, params};
use std::collections::BTreeSet;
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

const ADD_GADGET: MigrationDef = MigrationDef {
    name: "27_add_gadget",
    up_sql: "CREATE TABLE Gadget (id INTEGER PRIMARY KEY);",
    down_sql: Some("DROP TABLE Gadget;"),
    kind: MigrationKind::Additive,
    data_down: "full",
};

/// A migration an older build cannot run on untouched.
const ADD_GADGET_BREAKING: MigrationDef = MigrationDef {
    name: "26_add_gadget",
    up_sql: "CREATE TABLE Gadget (id INTEGER PRIMARY KEY);",
    down_sql: Some("DROP TABLE Gadget;"),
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
fn legacy(path: &Path) -> Connection {
    let set = base();
    let conn = Connection::open(path).unwrap();
    conn.pragma_update(None, "journal_mode", "WAL").unwrap();
    for def in &set.migrations[..25] {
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

fn opener(version: &str, migrations: i32) -> Opener {
    Opener {
        version: version.to_string(),
        migrations,
    }
}

fn at(seconds: u64) -> SystemTime {
    SystemTime::UNIX_EPOCH + Duration::from_secs(1_800_000_000 + seconds)
}

fn user_version(conn: &Connection) -> i32 {
    conn.pragma_query_value(None, "user_version", |r| r.get(0))
        .unwrap()
}

fn open_read_only(path: &Path) -> Connection {
    Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap()
}

fn has_table(conn: &Connection, name: &str) -> bool {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1)",
        [name],
        |r| r.get(0),
    )
    .unwrap()
}

fn entries(dir: &Path) -> BTreeSet<String> {
    std::fs::read_dir(dir)
        .unwrap()
        .map(|e| e.unwrap().file_name().into_string().unwrap())
        .collect()
}

/// Bytes that stand for a previous backup of `channel`.
fn previous_bytes(channel: Channel) -> Vec<u8> {
    format!("previous {} backup", channel.as_str()).into_bytes()
}

fn put_previous(db_path: &Path, channel: Channel) -> PathBuf {
    let path = backup_path(db_path, channel);
    std::fs::write(&path, previous_bytes(channel)).unwrap();
    path
}

// --- Channels, the last opener, file names ----------------------------------

#[test]
fn channels_are_read_from_the_version_and_ordered() {
    assert_eq!(Channel::of_version("2.1.0"), Channel::Stable);
    assert_eq!(Channel::of_version("2.1.0-beta.3"), Channel::Beta);
    assert_eq!(Channel::of_version("2.1.0-alpha.1"), Channel::Alpha);
    assert_eq!(Channel::of_version("2.1.0-snapshot.abc"), Channel::Snapshot);
    assert!(Channel::Stable < Channel::Beta);
    assert!(Channel::Beta < Channel::Alpha);
    assert!(Channel::Alpha < Channel::Snapshot);
    assert_eq!(
        Channel::ALL,
        [
            Channel::Stable,
            Channel::Beta,
            Channel::Alpha,
            Channel::Snapshot
        ]
    );
    let names: Vec<_> = Channel::ALL.iter().map(|c| c.as_str()).collect();
    assert_eq!(names, ["stable", "beta", "alpha", "snapshot"]);
}

#[test]
fn the_last_opener_round_trips_and_is_none_when_absent() {
    let (_d, path) = temp_db();
    let conn = migrated(&path, &base());
    assert_eq!(read_last_opener(&conn), None, "no row");

    let written = opener("2.1.0-beta.2", 26);
    write_last_opener(&conn, &written).unwrap();
    assert_eq!(read_last_opener(&conn), Some(written));
    let value: String = conn
        .query_row(
            "SELECT value FROM FrontendPreference WHERE key = ?1",
            [LAST_OPENER_KEY],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(value, "2.1.0-beta.2|26");

    let replaced = opener("2.1.0", 27);
    write_last_opener(&conn, &replaced).unwrap();
    assert_eq!(read_last_opener(&conn), Some(replaced));

    conn.execute(
        "UPDATE FrontendPreference SET value = 'garbage' WHERE key = ?1",
        [LAST_OPENER_KEY],
    )
    .unwrap();
    assert_eq!(read_last_opener(&conn), None, "unreadable value");

    let (_d2, early) = temp_db();
    let mut first_ten = base();
    first_ten.migrations.truncate(10);
    let conn = migrated(&early, &first_ten);
    assert!(!has_table(&conn, "FrontendPreference"));
    assert_eq!(read_last_opener(&conn), None, "no table");
}

#[test]
fn an_unchanged_last_opener_is_not_written_again() {
    let (_d, path) = temp_db();
    let conn = migrated(&path, &base());
    let updated_at = |conn: &Connection| -> i64 {
        conn.query_row(
            "SELECT updatedAt FROM FrontendPreference WHERE key = ?1",
            [LAST_OPENER_KEY],
            |r| r.get(0),
        )
        .unwrap()
    };
    let build = opener("2.1.0", BASE);
    assert!(write_last_opener(&conn, &build).unwrap(), "first record");
    conn.execute(
        "UPDATE FrontendPreference SET updatedAt = 1 WHERE key = ?1",
        [LAST_OPENER_KEY],
    )
    .unwrap();
    let before = updated_at(&conn);
    let changes = conn.total_changes();

    assert!(!write_last_opener(&conn, &build).unwrap(), "unchanged");
    assert_eq!(conn.total_changes(), changes, "nothing was written");
    assert_eq!(updated_at(&conn), before);

    let next = opener("2.1.1", BASE);
    assert!(write_last_opener(&conn, &next).unwrap(), "a new build");
    assert_eq!(read_last_opener(&conn), Some(next));
    assert_ne!(updated_at(&conn), before);
}

#[test]
fn file_names_are_the_wire_contract() {
    let db = Path::new("/x/gdl_conf.db");
    let expected = [
        (Channel::Stable, "/x/gdl_conf.backup-stable.db"),
        (Channel::Beta, "/x/gdl_conf.backup-beta.db"),
        (Channel::Alpha, "/x/gdl_conf.backup-alpha.db"),
        (Channel::Snapshot, "/x/gdl_conf.backup-snapshot.db"),
    ];
    for (channel, literal) in expected {
        assert_eq!(backup_path(db, channel), PathBuf::from(literal));
    }
    assert_eq!(RESTORED_MARKER, "gdl_conf.restored.json");
    assert_eq!(LAST_OPENER_KEY, "core.last_opened_by");
}

// --- When a backup is taken --------------------------------------------------

#[test]
fn a_pending_migration_backs_up_into_the_last_openers_channel() {
    let (dir, path) = temp_db();
    let conn = migrated(&path, &base());
    write_last_opener(&conn, &opener("2.1.0-beta.2", BASE)).unwrap();
    let set = extend(&base(), &[ADD_WIDGET]);
    let plan = set.plan(&conn).unwrap();
    assert_eq!(plan, OpenPlan::Forward { from: BASE });

    let outcome = back_up_before(
        &plan,
        &conn,
        &path,
        &opener("2.1.0-beta.3", BASE + 1),
        at(0),
    );

    let target = dir.path().join("gdl_conf.backup-beta.db");
    assert_eq!(outcome, BackupOutcome::Written(target.clone()));
    assert_eq!(user_version(&open_read_only(&target)), BASE);
}

#[test]
fn no_recorded_opener_means_stable() {
    let (dir, path) = temp_db();
    let conn = migrated(&path, &base());
    let set = extend(&base(), &[ADD_WIDGET]);
    let plan = set.plan(&conn).unwrap();

    let outcome = back_up_before(
        &plan,
        &conn,
        &path,
        &opener("2.1.0-beta.3", BASE + 1),
        at(0),
    );

    let target = dir.path().join("gdl_conf.backup-stable.db");
    assert_eq!(outcome, BackupOutcome::Written(target.clone()));
    assert_eq!(user_version(&open_read_only(&target)), BASE);
}

#[test]
fn a_legacy_history_is_backed_up_untouched() {
    let (dir, path) = temp_db();
    let conn = legacy(&path);
    let set = carbon_repos::get_migrations().0;
    let plan = set.plan(&conn).unwrap();
    assert_eq!(plan, OpenPlan::Legacy);

    let outcome = back_up_before(&plan, &conn, &path, &opener("2.1.0", set.count()), at(0));

    let target = dir.path().join("gdl_conf.backup-stable.db");
    assert_eq!(outcome, BackupOutcome::Written(target.clone()));
    let copy = open_read_only(&target);
    assert!(has_table(&copy, "_prisma_migrations"));
    assert_eq!(user_version(&copy), 0);
    assert!(has_table(&conn, "_prisma_migrations"), "source untouched");
    assert_eq!(user_version(&conn), 0, "source untouched");
}

#[test]
fn a_higher_channel_backs_up_with_nothing_pending() {
    let (dir, path) = temp_db();
    let conn = migrated(&path, &base());
    write_last_opener(&conn, &opener("2.1.0", BASE)).unwrap();
    let plan = base().plan(&conn).unwrap();
    assert_eq!(plan, OpenPlan::Current);

    let outcome = back_up_before(&plan, &conn, &path, &opener("2.1.1-beta.1", BASE), at(0));

    let target = dir.path().join("gdl_conf.backup-stable.db");
    assert_eq!(outcome, BackupOutcome::Written(target.clone()));
    assert_eq!(user_version(&open_read_only(&target)), BASE);
}

#[test]
fn the_same_or_a_lower_channel_with_nothing_pending_writes_nothing() {
    let cases = [
        ("2.1.0-beta.1", "2.1.0-beta.2"),
        ("2.1.0-beta.1", "2.1.0"),
        ("2.1.0-snapshot.x", "2.1.0-alpha.1"),
        ("2.1.0", "2.1.1"),
    ];
    for (last, this) in cases {
        let (dir, path) = temp_db();
        let conn = migrated(&path, &base());
        write_last_opener(&conn, &opener(last, BASE)).unwrap();
        let plan = base().plan(&conn).unwrap();
        assert_eq!(plan, OpenPlan::Current);
        let before = entries(dir.path());

        let outcome = back_up_before(&plan, &conn, &path, &opener(this, BASE), at(0));

        assert_eq!(outcome, BackupOutcome::NotNeeded, "{last} then {this}");
        assert_eq!(entries(dir.path()), before, "{last} then {this}");
    }
}

#[test]
fn a_fresh_ahead_or_diverged_database_is_never_backed_up() {
    // CENSUS-SELFTEST: backup.only-before-going-forward
    type Build = fn(&Path) -> Connection;
    let cases: [(OpenPlan, Build); 5] = [
        (OpenPlan::Fresh, |path| Connection::open(path).unwrap()),
        (OpenPlan::AheadAdditive, |path| {
            migrated(path, &extend(&base(), &[ADD_WIDGET]))
        }),
        (OpenPlan::AheadBreaking, |path| {
            migrated(path, &extend(&base(), &[ADD_WIDGET, DROP_WIDGET_LABEL]))
        }),
        (OpenPlan::MissingMetadata, |path| {
            let conn = migrated(path, &extend(&base(), &[ADD_WIDGET]));
            conn.execute("DELETE FROM _migrations WHERE version = 26", [])
                .unwrap();
            conn
        }),
        (OpenPlan::Diverged { version: 3 }, |path| {
            let conn = migrated(path, &base());
            conn.execute(
                "UPDATE _migrations SET checksum = 'deadbeef' WHERE version = 3",
                [],
            )
            .unwrap();
            conn
        }),
    ];
    for (expected, build) in cases {
        let (_d, path) = temp_db();
        let conn = build(&path);
        let plan = base().plan(&conn).unwrap();
        assert_eq!(plan, expected);
        let previous: Vec<_> = Channel::ALL
            .iter()
            .map(|&c| put_previous(&path, c))
            .collect();

        // A snapshot build after a stable one would back up on a channel
        // crossing; the plan alone rules it out.
        let outcome = back_up_before(
            &plan,
            &conn,
            &path,
            &opener("2.2.0-snapshot.x", BASE),
            at(0),
        );

        assert_eq!(outcome, BackupOutcome::NotNeeded, "{expected:?}");
        for (file, channel) in previous.iter().zip(Channel::ALL) {
            assert_eq!(
                std::fs::read(file).unwrap(),
                previous_bytes(channel),
                "{expected:?}"
            );
        }
    }
}

#[test]
fn a_new_backup_replaces_the_one_of_its_channel_only() {
    let (_d, path) = temp_db();
    let conn = migrated(&path, &base());
    write_last_opener(&conn, &opener("2.1.0-beta.2", BASE)).unwrap();
    for channel in Channel::ALL {
        put_previous(&path, channel);
    }
    let set = extend(&base(), &[ADD_WIDGET]);
    let plan = set.plan(&conn).unwrap();

    let outcome = back_up_before(
        &plan,
        &conn,
        &path,
        &opener("2.1.0-beta.3", BASE + 1),
        at(0),
    );

    let beta = backup_path(&path, Channel::Beta);
    assert_eq!(outcome, BackupOutcome::Written(beta.clone()));
    assert_eq!(user_version(&open_read_only(&beta)), BASE);
    for channel in [Channel::Stable, Channel::Alpha, Channel::Snapshot] {
        assert_eq!(
            std::fs::read(backup_path(&path, channel)).unwrap(),
            previous_bytes(channel),
            "{channel:?}"
        );
    }
}

/// A source the stable build at `BASE` last opened after a beta extended it
/// with `extra`, opened now by that beta again: the rule would write into the
/// stable file.
fn extended_by_beta(path: &Path, extra: &[MigrationDef]) -> (Connection, OpenPlan, Opener) {
    let set = extend(&base(), extra);
    let conn = migrated(path, &set);
    write_last_opener(&conn, &opener("2.1.0", BASE)).unwrap();
    let plan = set.plan(&conn).unwrap();
    assert_eq!(plan, OpenPlan::Current);
    (conn, plan, opener("2.1.0-beta.1", set.count()))
}

/// A dated backup of a stable database, as an earlier start left it.
fn put_dated_stable(db_path: &Path) -> (PathBuf, Vec<u8>) {
    backup_of(db_path, Channel::Stable, at(1), at_base);
    let file = backup_path(db_path, Channel::Stable);
    let bytes = std::fs::read(&file).unwrap();
    (file, bytes)
}

fn group_names(conn: &Connection) -> Vec<String> {
    conn.prepare("SELECT name FROM InstanceGroup ORDER BY id")
        .unwrap()
        .query_map([], |r| r.get(0))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap()
}

#[test]
fn a_fresher_copy_replaces_the_backup_when_the_gap_is_additive() {
    let (_d, path) = temp_db();
    let (conn, plan, this_build) = extended_by_beta(&path, &[ADD_WIDGET]);
    conn.execute(
        "INSERT INTO InstanceGroup (name, groupIndex) VALUES ('fresh', 7)",
        [],
    )
    .unwrap();
    let (stable, _) = put_dated_stable(&path);

    let outcome = back_up_before(&plan, &conn, &path, &this_build, at(50));

    assert_eq!(outcome, BackupOutcome::Written(stable.clone()));
    let copy = open_read_only(&stable);
    assert_eq!(user_version(&copy), BASE + 1);
    assert_eq!(group_names(&copy), group_names(&conn));
    assert!(group_names(&copy).contains(&"fresh".to_string()));
}

#[test]
fn the_backup_is_kept_when_the_gap_holds_a_breaking_migration() {
    // CENSUS-SELFTEST: backup.keep-better-existing
    let (_d, path) = temp_db();
    let (conn, plan, this_build) = extended_by_beta(&path, &[ADD_GADGET_BREAKING]);
    let (stable, bytes) = put_dated_stable(&path);

    let outcome = back_up_before(&plan, &conn, &path, &this_build, at(50));

    assert_eq!(outcome, BackupOutcome::KeptExisting(stable.clone()));
    assert_eq!(std::fs::read(&stable).unwrap(), bytes);

    std::fs::remove_file(&stable).unwrap();
    let outcome = back_up_before(&plan, &conn, &path, &this_build, at(50));
    assert_eq!(outcome, BackupOutcome::Written(stable.clone()));
    assert_eq!(user_version(&open_read_only(&stable)), BASE + 1);
}

#[test]
fn the_backup_is_kept_when_a_migration_in_the_gap_has_no_record() {
    // CENSUS-SELFTEST: backup.keep-better-existing
    let (_d, path) = temp_db();
    let (conn, plan, this_build) = extended_by_beta(&path, &[ADD_WIDGET, ADD_GADGET]);
    conn.execute("DELETE FROM _migrations WHERE version = ?1", [BASE + 1])
        .unwrap();
    let (stable, bytes) = put_dated_stable(&path);

    let outcome = back_up_before(&plan, &conn, &path, &this_build, at(50));

    assert_eq!(outcome, BackupOutcome::KeptExisting(stable.clone()));
    assert_eq!(std::fs::read(&stable).unwrap(), bytes);
}

#[test]
fn alternating_channels_keeps_the_backup_fresh_and_backs_up_before_a_breaking_update() {
    let stable_set = base();
    let beta_set = extend(&base(), &[ADD_WIDGET]);
    let breaking_beta_set = extend(&base(), &[ADD_WIDGET, DROP_WIDGET_LABEL]);
    let stable_build = opener("2.1.0", stable_set.count());
    let beta_build = opener("2.2.0-beta.1", beta_set.count());
    let breaking_beta_build = opener("2.2.0-beta.2", breaking_beta_set.count());
    let (_d, path) = temp_db();
    let stable_file = backup_path(&path, Channel::Stable);
    let rename = |conn: &Connection, name: &str| {
        conn.execute("UPDATE InstanceGroup SET name = ?1 WHERE id = 1", [name])
            .unwrap();
    };
    let backed_up_name = || group_names(&open_read_only(&stable_file))[0].clone();

    // The stable build creates the database.
    let mut conn = migrated(&path, &stable_set);
    write_last_opener(&conn, &stable_build).unwrap();
    conn.execute(
        "INSERT INTO InstanceGroup (id, name, groupIndex) VALUES (1, 'stable 0', 0)",
        [],
    )
    .unwrap();

    // The beta takes over: a migration is pending, the stable state is copied.
    let plan = beta_set.plan(&conn).unwrap();
    assert_eq!(
        back_up_before(&plan, &conn, &path, &beta_build, at(10)),
        BackupOutcome::Written(stable_file.clone())
    );
    assert_eq!(backed_up_name(), "stable 0");
    beta_set.to_latest(&mut conn).unwrap();
    write_last_opener(&conn, &beta_build).unwrap();

    for (round, time) in [(1, 20), (2, 30)] {
        // The stable build runs on the additive extension and changes a row.
        let plan = stable_set.plan(&conn).unwrap();
        assert_eq!(plan, OpenPlan::AheadAdditive);
        assert_eq!(
            back_up_before(&plan, &conn, &path, &stable_build, at(time)),
            BackupOutcome::NotNeeded
        );
        write_last_opener(&conn, &stable_build).unwrap();
        let name = format!("stable {round}");
        rename(&conn, &name);

        // The beta opens it again: the stable file follows the rows.
        let plan = beta_set.plan(&conn).unwrap();
        assert_eq!(
            back_up_before(&plan, &conn, &path, &beta_build, at(time + 1)),
            BackupOutcome::Written(stable_file.clone()),
            "round {round}"
        );
        assert_eq!(backed_up_name(), name, "round {round}");
        write_last_opener(&conn, &beta_build).unwrap();
        rename(&conn, &format!("beta {round}"));
    }

    // A last stable open, then a beta that brings a breaking migration.
    let plan = stable_set.plan(&conn).unwrap();
    assert_eq!(
        back_up_before(&plan, &conn, &path, &stable_build, at(40)),
        BackupOutcome::NotNeeded
    );
    write_last_opener(&conn, &stable_build).unwrap();
    rename(&conn, "stable last");
    let plan = breaking_beta_set.plan(&conn).unwrap();
    assert_eq!(plan, OpenPlan::Forward { from: BASE + 1 });
    assert_eq!(
        back_up_before(&plan, &conn, &path, &breaking_beta_build, at(50)),
        BackupOutcome::Written(stable_file.clone())
    );
    breaking_beta_set.to_latest(&mut conn).unwrap();
    write_last_opener(&conn, &breaking_beta_build).unwrap();

    // The stable build now refuses the database and is offered the fresh copy.
    assert_eq!(stable_set.plan(&conn).unwrap(), OpenPlan::AheadBreaking);
    assert_eq!(
        newest_usable(&stable_set, &path),
        usable(&path, Channel::Stable, at(50))
    );
    assert_eq!(backed_up_name(), "stable last");
    assert_eq!(
        stable_set.plan(&open_read_only(&stable_file)).unwrap(),
        OpenPlan::AheadAdditive
    );
}

#[test]
fn something_that_is_not_a_backup_at_the_target_is_not_kept() {
    let (_d, path) = temp_db();
    let (conn, plan, this_build) = extended_by_beta(&path, &[ADD_GADGET_BREAKING]);
    let stable = backup_path(&path, Channel::Stable);

    std::fs::write(&stable, b"").unwrap();
    let outcome = back_up_before(&plan, &conn, &path, &this_build, at(50));
    assert_eq!(
        outcome,
        BackupOutcome::Written(stable.clone()),
        "empty file"
    );

    // A database at the name that does not say when it was taken.
    std::fs::remove_file(&stable).unwrap();
    let mut undated = Connection::open(&stable).unwrap();
    base().to_latest(&mut undated).unwrap();
    drop(undated);
    let outcome = back_up_before(&plan, &conn, &path, &this_build, at(50));
    assert_eq!(outcome, BackupOutcome::Written(stable.clone()), "undated");

    std::fs::remove_file(&stable).unwrap();
    std::fs::create_dir(&stable).unwrap();
    std::fs::write(stable.join("inside"), b"x").unwrap();
    let outcome = back_up_before(&plan, &conn, &path, &this_build, at(50));
    assert!(
        matches!(outcome, BackupOutcome::Failed(_)),
        "directory: {outcome:?}"
    );
}

#[test]
fn a_backup_that_cannot_be_written_reports_failure_and_keeps_the_old_one() {
    let (_d, path) = temp_db();
    let conn = migrated(&path, &base());
    let set = extend(&base(), &[ADD_WIDGET]);
    let plan = set.plan(&conn).unwrap();
    let stable = put_previous(&path, Channel::Stable);
    std::fs::create_dir(temp_path(&stable)).unwrap();

    let outcome = back_up_before(
        &plan,
        &conn,
        &path,
        &opener("2.1.0-beta.3", BASE + 1),
        at(0),
    );

    let BackupOutcome::Failed(failure) = &outcome else {
        panic!("outcome {outcome:?}");
    };
    // What failed, never where: the path holds the user's name.
    assert!(failure.kind.starts_with("io "), "{failure:?}");
    assert!(failure.code.is_some(), "{failure:?}");
    let folder = path.parent().unwrap().to_string_lossy().into_owned();
    assert!(!format!("{failure:?}").contains(&folder), "{failure:?}");
    assert_eq!(
        std::fs::read(&stable).unwrap(),
        previous_bytes(Channel::Stable)
    );
}

// --- Which backup a build can open -------------------------------------------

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

fn at_base(path: &Path) -> Connection {
    migrated(path, &base())
}

fn breaking_ahead(path: &Path) -> Connection {
    migrated(path, &extend(&base(), &[ADD_WIDGET, DROP_WIDGET_LABEL]))
}

fn diverged(path: &Path) -> Connection {
    let conn = migrated(path, &base());
    conn.execute(
        "UPDATE _migrations SET checksum = 'deadbeef' WHERE version = 3",
        [],
    )
    .unwrap();
    conn
}

fn usable(db_path: &Path, channel: Channel, taken: SystemTime) -> Option<UsableBackup> {
    Some(UsableBackup {
        path: backup_path(db_path, channel),
        taken_at: taken,
    })
}

#[test]
fn the_newest_backup_the_build_can_open_is_chosen() {
    let (_d, path) = temp_db();
    backup_of(&path, Channel::Stable, at(100), at_base);
    backup_of(&path, Channel::Beta, at(300), at_base);
    backup_of(&path, Channel::Alpha, at(200), legacy);

    assert_eq!(
        newest_usable(&base(), &path),
        usable(&path, Channel::Beta, at(300))
    );
}

#[test]
fn a_backup_that_needs_undo_scripts_is_not_chosen() {
    // CENSUS-SELFTEST: backup.usable-without-undo
    let (_d, path) = temp_db();
    backup_of(&path, Channel::Beta, at(300), breaking_ahead);
    assert_eq!(newest_usable(&base(), &path), None);

    backup_of(&path, Channel::Stable, at(100), at_base);
    assert_eq!(
        newest_usable(&base(), &path),
        usable(&path, Channel::Stable, at(100))
    );
}

#[test]
fn an_additive_ahead_backup_counts_as_usable() {
    let (_d, path) = temp_db();
    backup_of(&path, Channel::Beta, at(100), |p| {
        migrated(p, &extend(&base(), &[ADD_WIDGET]))
    });

    assert_eq!(
        newest_usable(&base(), &path),
        usable(&path, Channel::Beta, at(100))
    );
}

#[test]
fn a_diverged_backup_is_not_chosen() {
    // CENSUS-SELFTEST: backup.usable-without-undo
    let (_d, path) = temp_db();
    backup_of(&path, Channel::Stable, at(100), diverged);

    assert_eq!(newest_usable(&base(), &path), None);
}

#[test]
fn no_backup_gives_none() {
    let (_d, path) = temp_db();
    drop(at_base(&path));

    assert_eq!(newest_usable(&base(), &path), None);
}

#[test]
fn a_file_that_is_not_a_database_is_skipped() {
    let (_d, path) = temp_db();
    std::fs::write(backup_path(&path, Channel::Stable), b"").unwrap();
    std::fs::create_dir(backup_path(&path, Channel::Beta)).unwrap();
    std::fs::write(
        backup_path(&path, Channel::Alpha),
        b"this is not a database, only some text",
    )
    .unwrap();

    assert_eq!(newest_usable(&base(), &path), None);
    assert_eq!(
        std::fs::read(backup_path(&path, Channel::Stable)).unwrap(),
        b""
    );
}

#[test]
fn choosing_leaves_nothing_beside_the_backups() {
    let (dir, path) = temp_db();
    drop(at_base(&path));
    backup_of(&path, Channel::Stable, at(100), at_base);
    backup_of(&path, Channel::Beta, at(200), breaking_ahead);
    backup_of(&path, Channel::Alpha, at(300), diverged);
    std::fs::write(backup_path(&path, Channel::Snapshot), b"").unwrap();
    let before = entries(dir.path());
    let stable_bytes = std::fs::read(backup_path(&path, Channel::Stable)).unwrap();

    assert!(newest_usable(&base(), &path).is_some());

    assert_eq!(entries(dir.path()), before);
    assert_eq!(
        std::fs::read(backup_path(&path, Channel::Stable)).unwrap(),
        stable_bytes
    );
}

#[test]
fn a_clock_that_went_backwards_still_gives_a_usable_backup() {
    let (_d, path) = temp_db();
    backup_of(&path, Channel::Stable, at(100), at_base);
    backup_of(&path, Channel::Beta, at(500), diverged);

    assert_eq!(
        newest_usable(&base(), &path),
        usable(&path, Channel::Stable, at(100))
    );
}

#[test]
fn a_backup_with_no_record_of_when_it_was_taken_is_not_chosen() {
    let (_d, path) = temp_db();
    // A database this build opens as it is, but not a copy this code wrote:
    // its header carries no taken-at. Left in the default rollback journal
    // mode, so a read-only open succeeds and only the missing date can skip it.
    let mut undated = Connection::open(backup_path(&path, Channel::Beta)).unwrap();
    base().to_latest(&mut undated).unwrap();
    drop(undated);
    let check = open_read_only(&backup_path(&path, Channel::Beta));
    assert_eq!(base().plan(&check).unwrap(), OpenPlan::Current);
    drop(check);
    assert_eq!(
        carbon_repos::slim_copy::taken_at(&backup_path(&path, Channel::Beta)).unwrap(),
        None
    );

    assert_eq!(newest_usable(&base(), &path), None);

    backup_of(&path, Channel::Stable, at(100), at_base);
    assert_eq!(
        newest_usable(&base(), &path),
        usable(&path, Channel::Stable, at(100))
    );
}

#[test]
fn nothing_is_offered_while_the_restored_marker_stands() {
    // CENSUS-SELFTEST: backup.none-after-restore
    let (dir, path) = temp_db();
    backup_of(&path, Channel::Stable, at(100), at_base);
    let marker = dir.path().join(RESTORED_MARKER);
    std::fs::write(
        &marker,
        br#"{"backup":"gdl_conf.backup-stable.db","takenAt":1,"at":2}"#,
    )
    .unwrap();

    assert_eq!(newest_usable(&base(), &path), None);

    std::fs::remove_file(&marker).unwrap();
    assert_eq!(
        newest_usable(&base(), &path),
        usable(&path, Channel::Stable, at(100))
    );
}
