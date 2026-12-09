//! A user moving between release channels, every start going through
//! `open_database` as the launcher's does: the backup a lower channel's build
//! is offered is one it can open, and opening it again works.

use carbon_repos::backup::{
    BackupOutcome, Channel, Opener, RESTORED_MARKER, UsableBackup, backup_path,
};
use carbon_repos::compat::{
    MigrationDef, MigrationKind, MigrationSet, OpenPlan, OpenVerdict, RefusalKind,
};
use carbon_repos::database_open::{OpenReport, OpenRequest};
use rusqlite::{Connection, OpenFlags};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

fn base() -> MigrationSet {
    let mut set = carbon_repos::get_migrations().0;
    assert!(set.migrations.len() >= 25);
    set.migrations.truncate(25);
    set
}

fn extend(base: &MigrationSet, extra: &[MigrationDef]) -> MigrationSet {
    let mut migrations = base.migrations.clone();
    migrations.extend_from_slice(extra);
    MigrationSet { migrations }
}

/// Beta's migration: breaking, with an undo script that works.
const BETA_GADGET: MigrationDef = MigrationDef {
    name: "26_add_gadget",
    up_sql: "CREATE TABLE Gadget (id INTEGER PRIMARY KEY);",
    down_sql: Some("DROP TABLE Gadget;"),
    kind: MigrationKind::Breaking,
    data_down: "full",
};

/// Beta's migration with an undo script that raises.
const BETA_GADGET_NO_WAY_BACK: MigrationDef = MigrationDef {
    down_sql: Some("SELECT RAISE(ABORT, 'no way back');"),
    ..BETA_GADGET
};

/// A stable hotfix at the position beta's migration holds.
const STABLE_HOTFIX: MigrationDef = MigrationDef {
    name: "26_hotfix",
    up_sql: "CREATE TABLE Hotfix (id INTEGER PRIMARY KEY);",
    down_sql: Some("DROP TABLE Hotfix;"),
    kind: MigrationKind::Breaking,
    data_down: "full",
};

/// Alpha's second migration, whose undo script raises.
const ALPHA_SPROCKET: MigrationDef = MigrationDef {
    name: "27_add_sprocket",
    up_sql: "CREATE TABLE Sprocket (id INTEGER PRIMARY KEY);",
    down_sql: Some("SELECT RAISE(ABORT, 'no way back');"),
    kind: MigrationKind::Breaking,
    data_down: "full",
};

/// A build: the migrations it carries and the version it reports.
struct Build {
    set: MigrationSet,
    version: &'static str,
}

impl Build {
    fn opener(&self) -> Opener {
        Opener {
            version: self.version.to_string(),
            migrations: self.set.count(),
        }
    }

    /// Opens the database at `path` as the launcher does, at `now`.
    fn open(&self, path: &Path, now: SystemTime) -> OpenReport {
        let mut conn = Connection::open(path).unwrap();
        conn.pragma_update(None, "journal_mode", "WAL").unwrap();
        let report = self
            .set
            .open_database(
                &mut conn,
                OpenRequest {
                    db_path: path,
                    this_build: self.opener(),
                    now,
                    announce: &mut |_| {},
                },
            )
            .unwrap();
        conn.close().unwrap();
        report
    }
}

fn stable() -> Build {
    Build {
        set: base(),
        version: "2.1.0",
    }
}

fn beta() -> Build {
    Build {
        set: extend(&base(), &[BETA_GADGET]),
        version: "2.2.0-beta.1",
    }
}

fn beta_without_a_way_back() -> Build {
    Build {
        set: extend(&base(), &[BETA_GADGET_NO_WAY_BACK]),
        version: "2.2.0-beta.1",
    }
}

fn at(seconds: u64) -> SystemTime {
    SystemTime::UNIX_EPOCH + Duration::from_secs(1_800_000_000 + seconds)
}

/// A data folder whose database a stable build has been running on.
fn started_on_stable() -> (tempfile::TempDir, PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("gdl_conf.db");
    {
        let mut conn = Connection::open(&path).unwrap();
        conn.pragma_update(None, "journal_mode", "WAL").unwrap();
        base().to_latest(&mut conn).unwrap();
    }
    let report = stable().open(&path, at(0));
    assert_eq!(report.verdict, OpenVerdict::Proceed);
    (dir, path)
}

fn open_read_only(path: &Path) -> Connection {
    Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap()
}

fn user_version_of(path: &Path) -> i32 {
    open_read_only(path)
        .pragma_query_value(None, "user_version", |r| r.get(0))
        .unwrap()
}

fn group_names(path: &Path) -> Vec<String> {
    open_read_only(path)
        .prepare("SELECT name FROM InstanceGroup ORDER BY id")
        .unwrap()
        .query_map([], |r| r.get(0))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap()
}

fn add_group(path: &Path, name: &str) {
    Connection::open(path)
        .unwrap()
        .execute(
            "INSERT INTO InstanceGroup (name, groupIndex) VALUES (?1, 0)",
            [name],
        )
        .unwrap();
}

fn stable_backup(path: &Path, taken: SystemTime) -> Option<UsableBackup> {
    Some(UsableBackup {
        path: backup_path(path, Channel::Stable),
        taken_at: taken,
    })
}

/// What the launcher's Restore does: the backup copied over the database, and
/// the marker written beside it first.
fn restore(path: &Path, backup: &UsableBackup) {
    std::fs::write(path.with_file_name(RESTORED_MARKER), b"{}").unwrap();
    std::fs::copy(&backup.path, path).unwrap();
}

#[test]
fn stable_to_beta_and_back_with_working_undo_scripts() {
    let (_d, path) = started_on_stable();

    let report = beta().open(&path, at(100));
    assert_eq!(
        report.backup,
        BackupOutcome::Written(backup_path(&path, Channel::Stable))
    );
    assert_eq!(report.verdict, OpenVerdict::Proceed);
    assert_eq!(user_version_of(&backup_path(&path, Channel::Stable)), 25);
    add_group(&path, "made on beta");

    let report = stable().open(&path, at(200));
    assert_eq!(report.verdict, OpenVerdict::Downgraded);
    assert_eq!(report.offer, None);
    assert_eq!(user_version_of(&path), 25);
    assert!(group_names(&path).contains(&"made on beta".to_string()));
}

/// Stable, then a beta whose undo script fails, then stable refused and the
/// offered backup restored. Returns the folder with the marker still standing.
fn restored_after_a_failed_undo() -> (tempfile::TempDir, PathBuf) {
    let (dir, path) = started_on_stable();
    let report = beta_without_a_way_back().open(&path, at(100));
    assert_eq!(report.verdict, OpenVerdict::Proceed);

    let report = stable().open(&path, at(200));
    assert_eq!(
        report.verdict,
        OpenVerdict::Refuse(RefusalKind::DowngradeFailed)
    );
    assert_eq!(report.offer, stable_backup(&path, at(100)));
    restore(&path, report.offer.as_ref().unwrap());
    (dir, path)
}

#[test]
fn stable_to_beta_and_back_when_the_undo_script_fails() {
    let (_d, path) = restored_after_a_failed_undo();
    let marker = path.with_file_name(RESTORED_MARKER);

    let report = stable().open(&path, at(300));

    assert_eq!(report.verdict, OpenVerdict::Proceed);
    assert_eq!(report.offer, None);
    assert_eq!(user_version_of(&path), 25);
    std::fs::remove_file(marker).unwrap();
}

#[test]
fn back_on_beta_after_a_restore_the_update_runs_again() {
    let (_d, path) = restored_after_a_failed_undo();
    assert_eq!(stable().open(&path, at(300)).verdict, OpenVerdict::Proceed);
    std::fs::remove_file(path.with_file_name(RESTORED_MARKER)).unwrap();

    let report = beta_without_a_way_back().open(&path, at(400));

    assert_eq!(report.plan, OpenPlan::Forward { from: 25 });
    assert_eq!(
        report.backup,
        BackupOutcome::Written(backup_path(&path, Channel::Stable))
    );
    assert_eq!(report.verdict, OpenVerdict::Proceed);
    assert_eq!(user_version_of(&path), 26);
}

#[test]
fn a_stable_hotfix_that_diverges_from_beta_is_answered_by_the_stable_backup() {
    let (_d, path) = started_on_stable();
    assert_eq!(beta().open(&path, at(100)).verdict, OpenVerdict::Proceed);
    let hotfix = Build {
        set: extend(&base(), &[STABLE_HOTFIX]),
        version: "2.1.1",
    };

    let report = hotfix.open(&path, at(200));

    assert_eq!(
        report.verdict,
        OpenVerdict::Refuse(RefusalKind::Diverged { version: 26 })
    );
    assert_eq!(report.offer, stable_backup(&path, at(100)));

    let elsewhere = tempfile::tempdir().unwrap();
    let restored = elsewhere.path().join("gdl_conf.db");
    std::fs::copy(&report.offer.unwrap().path, &restored).unwrap();
    assert_eq!(
        hotfix.open(&restored, at(300)).verdict,
        OpenVerdict::Proceed
    );
    assert_eq!(user_version_of(&restored), 26);
}

#[test]
fn alpha_to_beta_falls_back_to_the_stable_backup_when_there_is_no_beta_one() {
    let (_d, path) = started_on_stable();
    let alpha = Build {
        set: extend(&base(), &[BETA_GADGET, ALPHA_SPROCKET]),
        version: "2.3.0-alpha.1",
    };
    assert_eq!(alpha.open(&path, at(100)).verdict, OpenVerdict::Proceed);
    assert!(!backup_path(&path, Channel::Beta).exists());

    let report = beta().open(&path, at(200));

    assert_eq!(
        report.verdict,
        OpenVerdict::Refuse(RefusalKind::DowngradeFailed)
    );
    assert_eq!(report.offer, stable_backup(&path, at(100)));
}
