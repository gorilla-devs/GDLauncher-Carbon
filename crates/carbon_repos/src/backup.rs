//! One backup of the database per release channel, so a build of a lower
//! channel can come back to the database as its channel last left it.
//!
//! A backup is a slim copy taken before this build changes the format going
//! forward, or when a build of a higher channel first opens a database. It goes
//! into the file of the channel that last opened the database. When a build
//! refuses a database, the newest backup it can open without undo scripts is
//! the one offered back.

/// Where the copy taken before undo scripts run lives beside the database.
pub use crate::compat::snapshot_path_for;
use crate::compat::{MigrationSet, OpenPlan, recorded_range_is_additive};
use crate::db_error::DbResult;
use crate::dbtypes::DbDateTime;
use crate::slim_copy;
use rusqlite::{Connection, MAIN_DB, OpenFlags, OptionalExtension, params};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::time::SystemTime;

// --- Channels ----------------------------------------------------------------

/// A release channel, ordered from the most to the least conservative.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Channel {
    Stable,
    Beta,
    Alpha,
    Snapshot,
}

impl Channel {
    pub const ALL: [Channel; 4] = [
        Channel::Stable,
        Channel::Beta,
        Channel::Alpha,
        Channel::Snapshot,
    ];

    /// The channel a build's version string belongs to.
    pub fn of_version(version: &str) -> Channel {
        if version.contains("snapshot") {
            Channel::Snapshot
        } else if version.contains("alpha") {
            Channel::Alpha
        } else if version.contains("beta") {
            Channel::Beta
        } else {
            Channel::Stable
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Channel::Stable => "stable",
            Channel::Beta => "beta",
            Channel::Alpha => "alpha",
            Channel::Snapshot => "snapshot",
        }
    }
}

// --- The last opener ---------------------------------------------------------

/// A build, as far as the database cares: its version and how many migrations it carries.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Opener {
    pub version: String,
    pub migrations: i32,
}

/// The `FrontendPreference` key holding the build that last opened the
/// database cleanly, as `<version>|<migrations>`.
pub const LAST_OPENER_KEY: &str = "core.last_opened_by";

/// The file the main process writes beside the database before it restores a
/// backup. While it stands, no backup is offered, so a refusal that repeats
/// after a restore cannot loop.
pub const RESTORED_MARKER: &str = "gdl_conf.restored.json";

/// The build that last opened the database. `None` when there is no
/// preference table, no row, or a value that cannot be read, and on any SQL
/// error: reading it never stops a start.
pub fn read_last_opener(conn: &Connection) -> Option<Opener> {
    let value: String = conn
        .query_row(
            "SELECT value FROM FrontendPreference WHERE key = ?1",
            [LAST_OPENER_KEY],
            |r| r.get(0),
        )
        .ok()?;
    let (version, migrations) = value.split_once('|')?;
    if version.is_empty() {
        return None;
    }
    Some(Opener {
        version: version.to_string(),
        migrations: migrations.parse().ok()?,
    })
}

/// Records `opener` as the build that last opened the database. Every clean
/// start calls this, so a value already stored is left as it is, which saves
/// a commit and a sync on most starts. True when it was written.
pub fn write_last_opener(conn: &Connection, opener: &Opener) -> DbResult<bool> {
    let value = format!("{}|{}", opener.version, opener.migrations);
    let stored: Option<String> = conn
        .query_row(
            "SELECT value FROM FrontendPreference WHERE key = ?1",
            [LAST_OPENER_KEY],
            |r| r.get(0),
        )
        .optional()?;
    if stored.as_deref() == Some(value.as_str()) {
        return Ok(false);
    }
    conn.execute(
        "INSERT OR REPLACE INTO FrontendPreference (key, value, updatedAt) VALUES (?1, ?2, ?3)",
        params![
            LAST_OPENER_KEY,
            value,
            DbDateTime(chrono::Utc::now().fixed_offset()),
        ],
    )?;
    Ok(true)
}

/// Records `opener` as the build that last opened the database, logging a
/// failure instead of returning it: a start that worked must not stop here.
pub fn record_last_opener(conn: &Connection, opener: &Opener) {
    if let Err(error) = write_last_opener(conn, opener) {
        tracing::warn!(
            "could not record {} as the build that last opened the database: {error}",
            opener.version
        );
    }
}

/// The backup file of `channel` beside the database at `db_path`.
pub fn backup_path(db_path: &Path, channel: Channel) -> PathBuf {
    db_path.with_file_name(format!("gdl_conf.backup-{}.db", channel.as_str()))
}

// --- When a backup is taken --------------------------------------------------

#[derive(Debug, PartialEq, Eq)]
pub enum BackupOutcome {
    Written(PathBuf),
    NotNeeded,
    /// The last opener could not open a copy of the source without undo
    /// scripts, and that channel already has a backup.
    KeptExisting(PathBuf),
    /// The copy could not be written. [`back_up_before`] has logged it, path
    /// and all.
    Failed(BackupFailure),
}

/// Why a backup could not be written, with no path in it: the same failure
/// reads the same on every computer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BackupFailure {
    /// Which part failed and how, as std or SQLite names it: `io
    /// PermissionDenied`, `sqlite DiskFull`.
    pub kind: String,
    /// The number the system gave the error, when it gave one: the OS error
    /// for a file operation, SQLite's extended result code for SQLite.
    pub code: Option<i32>,
}

impl BackupFailure {
    /// Whether the disk was full.
    pub fn is_disk_full(&self) -> bool {
        matches!(self.kind.as_str(), "sqlite DiskFull" | "io StorageFull")
    }

    fn of(error: &crate::db_error::DbError) -> Self {
        use crate::db_error::DbError;
        match error {
            DbError::Io(error) => BackupFailure {
                kind: format!("io {:?}", error.kind()),
                code: error.raw_os_error(),
            },
            DbError::Sqlite(rusqlite::Error::SqliteFailure(failure, _)) => BackupFailure {
                kind: format!("sqlite {:?}", failure.code),
                code: Some(failure.extended_code),
            },
            DbError::Sqlite(_) => BackupFailure {
                kind: "sqlite".to_string(),
                code: None,
            },
            DbError::Closed | DbError::Conversion(_) | DbError::LegacyHistory(_) => BackupFailure {
                kind: "other".to_string(),
                code: None,
            },
        }
    }
}

/// Takes the backup this open calls for, before anything changes the
/// database. Never returns an error: a backup must not stop a start.
///
/// A backup is taken when `plan` changes the format going forward, or when it
/// changes nothing but this build is on a higher channel than the last opener.
/// It goes into the file of the last opener's channel, `stable` when none is
/// recorded.
pub fn back_up_before(
    plan: &OpenPlan,
    conn: &Connection,
    db_path: &Path,
    this_build: &Opener,
    now: SystemTime,
) -> BackupOutcome {
    // Runs on every start. The pre-downgrade snapshot is written, and
    // rewritten when an account is removed, through a temporary file of its
    // own, which a crash can leave holding sign-in tokens.
    for channel in Channel::ALL {
        slim_copy::remove_stale_temp(&backup_path(db_path, channel));
    }
    slim_copy::remove_stale_temp(&snapshot_path_for(db_path));
    let last = read_last_opener(conn);
    let from = last
        .as_ref()
        .map_or(Channel::Stable, |last| Channel::of_version(&last.version));

    // A database this build would step back or refuse is never copied: the
    // copy would replace a good backup with one no lower build can use.
    // CENSUS-RULE: backup.only-before-going-forward
    let crosses_up = *plan == OpenPlan::Current && from < Channel::of_version(&this_build.version);
    if !plan.changes_format_forward() && !crosses_up {
        return BackupOutcome::NotNeeded;
    }

    let target = backup_path(db_path, from);
    // The fresher copy replaces the backup whenever the last opener could
    // open it as it is. When that build could not (a migration in between is
    // breaking or unrecorded, or it cannot be told), a copy now would hold a
    // format its own channel cannot use, so the backup it already has stays.
    // CENSUS-RULE: backup.keep-better-existing
    if let Some(last) = &last {
        let last_could_open = last_opener_could_open(conn, last).unwrap_or(false);
        if !last_could_open && is_backup(&target) {
            return BackupOutcome::KeptExisting(target);
        }
    }
    // No start of this build ever opened the database, yet it is in a newer
    // format than the backup already there: starts that failed (out of
    // room, say) left it part updated. The backup from before them stays.
    if last.is_none()
        && is_backup(&target)
        && let Some(backup) = format_of(&target)
        && conn
            .pragma_query_value(None, "user_version", |r| r.get::<_, i32>(0))
            .is_ok_and(|now| now > backup)
    {
        return BackupOutcome::KeptExisting(target);
    }

    match write_copy(conn, &target, now) {
        Ok(()) => BackupOutcome::Written(target),
        Err(error) => {
            // Logged here, so the failure is in the log whatever the rest of
            // the open does.
            tracing::warn!(
                "Could not write the backup {} before the update: {error}",
                target.display()
            );
            BackupOutcome::Failed(BackupFailure::of(&error))
        }
    }
}

/// Whether the build that last opened the database would open it now without
/// undo scripts: nothing was added since, or every migration since is
/// recorded and additive.
fn last_opener_could_open(conn: &Connection, last: &Opener) -> DbResult<bool> {
    let user_version: i32 = conn.pragma_query_value(None, "user_version", |r| r.get(0))?;
    if user_version <= last.migrations {
        return Ok(true);
    }
    recorded_range_is_additive(conn, last.migrations, user_version)
}

/// The format (`user_version`) of the database file at `path`, read from its
/// header: bytes 60 to 63.
fn format_of(path: &Path) -> Option<i32> {
    let mut header = [0u8; 64];
    std::fs::File::open(path)
        .and_then(|mut file| file.read_exact(&mut header))
        .ok()?;
    Some(i32::from_be_bytes([
        header[60], header[61], header[62], header[63],
    ]))
}

/// [`slim_copy::write_slim_copy`]; in tests, refused as a full disk refuses it.
fn write_copy(source: &Connection, target: &Path, taken_at: SystemTime) -> DbResult<()> {
    #[cfg(test)]
    if no_room::refused() {
        return Err(io::Error::from(io::ErrorKind::StorageFull).into());
    }
    slim_copy::write_slim_copy(source, target, taken_at)
}

/// A full disk, which refuses every new copy, for the tests of what happens
/// then.
#[cfg(test)]
pub(crate) mod no_room {
    use std::cell::Cell;

    thread_local! {
        static FULL: Cell<bool> = const { Cell::new(false) };
    }

    pub(crate) fn fill() {
        FULL.with(|full| full.set(true));
    }

    pub(super) fn refused() -> bool {
        FULL.with(Cell::get)
    }
}

/// A copy this code wrote: a regular file that says when it was taken.
fn is_backup(path: &Path) -> bool {
    path.is_file() && matches!(slim_copy::taken_at(path), Ok(Some(_)))
}

// --- Which backup a build can open -------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UsableBackup {
    pub path: PathBuf,
    pub taken_at: SystemTime,
}

/// The newest backup beside `db_path` whose plan `opens_without_undo`. Opens candidates
/// read-only. None while RESTORED_MARKER exists beside the database.
///
/// Files that are not databases are skipped, and so is a file that does not
/// say when it was taken: every copy this code writes does, so such a file
/// was put there by something else, and it would be offered with no date.
pub fn newest_usable(set: &MigrationSet, db_path: &Path) -> Option<UsableBackup> {
    // CENSUS-RULE: backup.none-after-restore
    if db_path.with_file_name(RESTORED_MARKER).exists() {
        return None;
    }
    Channel::ALL
        .iter()
        .map(|&channel| backup_path(db_path, channel))
        .filter(|path| opens_without_undo(set, path))
        .filter_map(|path| {
            let taken_at = slim_copy::taken_at(&path).ok().flatten()?;
            Some(UsableBackup { path, taken_at })
        })
        .max_by_key(|backup| backup.taken_at)
}

/// Whether this build would open the file at `path` without undo scripts. The
/// file is opened read-only, which creates nothing beside it.
fn opens_without_undo(set: &MigrationSet, path: &Path) -> bool {
    if !path.is_file() {
        return false;
    }
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let Ok(conn) = Connection::open_with_flags(path, flags) else {
        return false;
    };
    // CENSUS-RULE: backup.usable-without-undo
    set.plan(&conn).is_ok_and(|plan| plan.opens_without_undo())
}

// --- Removing an account from the backups ------------------------------------

/// What [`remove_account`] did to one file.
#[derive(Debug, PartialEq, Eq)]
pub enum Scrubbed {
    /// The file held nothing of the account and was left byte for byte.
    Unchanged,
    /// The file was written again without the account.
    Rewritten,
    /// The file could not be read or written again, and is gone.
    Deleted,
}

/// The settings columns that can name an account, each with the column that
/// is emptied along with it, as removing the account does in the database.
const SETTINGS_NAMING_AN_ACCOUNT: [(&str, Option<&str>); 2] = [
    ("activeAccountUuid", None),
    ("gdlAccountUuid", Some("gdlAccountStatus")),
];

/// The largest backup [`remove_account`] reads into memory. A slim copy is a
/// few megabytes; only a whole copy of a database an earlier development
/// build left can be this large, and it is deleted rather than read.
const LARGEST_BACKUP_READ: u64 = 256 * 1024 * 1024;

/// Bytes 18 and 19 of the SQLite header: the file format write and read
/// versions, 2 for a database in WAL mode and 1 for one without.
const WRITE_VERSION_OFFSET: usize = 18;
const READ_VERSION_OFFSET: usize = 19;
const WAL_VERSION: u8 = 2;
const LEGACY_VERSION: u8 = 1;

/// For every backup beside `db_path` (the four channel backups and the
/// pre-downgrade snapshot): deletes the Account row `uuid`, sets
/// AppConfiguration.activeAccountUuid and gdlAccountUuid to NULL where they
/// equal it (gdlAccountStatus with gdlAccountUuid), and rewrites the file. A
/// file that cannot be rewritten is deleted: a missing backup is safer than
/// one holding a removed sign-in.
///
/// Each file is read from its bytes into memory, where the rows are changed;
/// the result is written over the file as a new slim copy with the file's own
/// date. No free page of the new file keeps the tokens, and no other file
/// ever holds them. A file larger than [`LARGEST_BACKUP_READ`] is deleted
/// unread. A column or table an older format lacks is skipped. Files that do
/// not exist are not in the result, and neither is a file that could be
/// neither rewritten nor removed, which is logged.
pub fn remove_account(db_path: &Path, uuid: &str) -> Vec<(PathBuf, Scrubbed)> {
    remove_account_within(db_path, uuid, LARGEST_BACKUP_READ)
}

/// [`remove_account`], deleting rather than reading a file larger than
/// `largest` bytes.
fn remove_account_within(db_path: &Path, uuid: &str, largest: u64) -> Vec<(PathBuf, Scrubbed)> {
    let mut files: Vec<PathBuf> = Channel::ALL
        .iter()
        .map(|&channel| backup_path(db_path, channel))
        .collect();
    files.push(snapshot_path_for(db_path));
    files
        .into_iter()
        .filter_map(|path| {
            if let Err(error) = std::fs::symlink_metadata(&path)
                && error.kind() == io::ErrorKind::NotFound
            {
                return None;
            }
            let outcome = match scrub(&path, uuid, largest) {
                Ok(outcome) => outcome,
                Err(error) => {
                    tracing::warn!(
                        "could not remove the account {uuid} from {}, removing the file: {error}",
                        path.display()
                    );
                    // CENSUS-RULE: backup.removal-deletes-unrewritable
                    match std::fs::remove_file(&path) {
                        Ok(()) => Scrubbed::Deleted,
                        Err(error) if error.kind() == io::ErrorKind::NotFound => Scrubbed::Deleted,
                        Err(error) => {
                            tracing::error!(
                                "could not remove {}, which may still hold the removed account {uuid}: {error}",
                                path.display()
                            );
                            return None;
                        }
                    }
                }
            };
            Some((path, outcome))
        })
        .collect()
}

/// Removes `uuid` from the backup at `path`, or says it holds nothing of it.
/// Any error means the file could not be read or rewritten.
fn scrub(path: &Path, uuid: &str, largest: u64) -> DbResult<Scrubbed> {
    let memory = load(path, largest)?;
    // CENSUS-RULE: backup.removal-leaves-others-alone
    if !holds_account(&memory, uuid)? {
        return Ok(Scrubbed::Unchanged);
    }
    // Every copy this code writes says when it was taken, and the rewrite must
    // keep that date. A file without one cannot be written back as a backup.
    let Some(taken_at) = slim_copy::taken_at(path)? else {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "the file does not say when it was taken",
        )
        .into());
    };
    delete_account_rows(&memory, uuid)?;
    // CENSUS-RULE: backup.removal-rewrites-holder
    if let Err(error) = write_copy(&memory, path, taken_at) {
        // A new copy needs room for one more beside it. Without it the
        // backup, often the only way back to 2.0.40, is written over in
        // place instead, which needs none.
        tracing::warn!(
            "could not write {} again ({error}); writing it over in place",
            path.display()
        );
        overwrite(&memory, path)?;
    }
    Ok(Scrubbed::Rewritten)
}

/// Writes the database `memory` over the file at `path`, whose header it
/// keeps (and with it when the copy was taken). Compacted first, so no free
/// page holds a removed row; it is then no larger than the file, and needs
/// no room the file does not already have.
fn overwrite(memory: &Connection, path: &Path) -> DbResult<()> {
    use std::io::Write;
    memory.pragma_update(None, "temp_store", "MEMORY")?;
    memory.execute_batch("VACUUM")?;
    let bytes = memory.serialize(MAIN_DB)?;
    let mut file = std::fs::OpenOptions::new().write(true).open(path)?;
    file.write_all(&bytes)?;
    file.set_len(bytes.len() as u64)?;
    file.sync_all()?;
    Ok(())
}

/// Whether the database has an Account row `uuid`, or a settings column that
/// names it. A database without an Account table holds no account.
fn holds_account(conn: &Connection, uuid: &str) -> DbResult<bool> {
    if !has_column(conn, "Account", "uuid")? {
        return Ok(false);
    }
    if conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM Account WHERE uuid = ?1)",
        [uuid],
        |r| r.get(0),
    )? {
        return Ok(true);
    }
    for (column, _) in SETTINGS_NAMING_AN_ACCOUNT {
        if has_column(conn, "AppConfiguration", column)?
            && conn.query_row(
                &format!("SELECT EXISTS(SELECT 1 FROM AppConfiguration WHERE \"{column}\" = ?1)"),
                [uuid],
                |r| r.get(0),
            )?
        {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Deletes the account as the database does. Foreign keys are enforced, so a
/// table that references Account is treated as the live database treats it;
/// the settings columns are emptied by name too, because before GDL accounts
/// activeAccountUuid was not a foreign key and gdlAccountUuid never is.
fn delete_account_rows(conn: &Connection, uuid: &str) -> DbResult<()> {
    conn.pragma_update(None, "foreign_keys", true)?;
    let tx = conn.unchecked_transaction()?;
    for (column, with) in SETTINGS_NAMING_AN_ACCOUNT {
        if !has_column(&tx, "AppConfiguration", column)? {
            continue;
        }
        let mut set = format!("\"{column}\" = NULL");
        if let Some(with) = with
            && has_column(&tx, "AppConfiguration", with)?
        {
            set.push_str(&format!(", \"{with}\" = NULL"));
        }
        tx.execute(
            &format!("UPDATE AppConfiguration SET {set} WHERE \"{column}\" = ?1"),
            [uuid],
        )?;
    }
    tx.execute("DELETE FROM Account WHERE uuid = ?1", [uuid])?;
    tx.commit()?;
    Ok(())
}

/// Opens a copy of the backup at `path` in memory, writable, from its bytes.
/// The file is read through `std::fs` only: whatever form its path takes,
/// SQLite is never given it, and nothing is created beside the file. A file
/// larger than `largest` is not read.
fn load(path: &Path, largest: u64) -> DbResult<Connection> {
    let mut file = std::fs::File::open(path)?;
    let size = file.metadata()?.len();
    if size > largest {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("the file is {size} bytes, more than a backup is read at"),
        )
        .into());
    }
    let size = usize::try_from(size).map_err(|_| io::Error::from(io::ErrorKind::InvalidData))?;
    let mut header = [0u8; 100];
    match file.read_exact(&mut header) {
        Ok(()) => {}
        // SQLite would take an empty file for an empty database.
        Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => {
            return Err(not_a_database());
        }
        Err(error) => return Err(error.into()),
    }
    if &header[..slim_copy::HEADER_MAGIC.len()] != slim_copy::HEADER_MAGIC {
        return Err(not_a_database());
    }
    // A copy of a database in WAL mode says so in its write and read
    // versions; the memory copy is read as a database without a WAL, which
    // is what a file with no WAL beside it is.
    for version in &mut header[WRITE_VERSION_OFFSET..=READ_VERSION_OFFSET] {
        if *version == WAL_VERSION {
            *version = LEGACY_VERSION;
        }
    }
    let mut memory = Connection::open_in_memory()?;
    memory.deserialize_read_exact(MAIN_DB, header.as_slice().chain(file), size, false)?;
    Ok(memory)
}

fn not_a_database() -> crate::db_error::DbError {
    io::Error::new(io::ErrorKind::InvalidData, "the file is not a database").into()
}

fn has_column(conn: &Connection, table: &str, column: &str) -> DbResult<bool> {
    Ok(conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info(?1) WHERE name = ?2)",
        [table, column],
        |r| r.get(0),
    )?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn a_file_larger_than_the_bound_is_deleted_without_being_read() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("gdl_conf.db");
        let source = Connection::open_in_memory().unwrap();
        source
            .execute_batch("CREATE TABLE Account (uuid TEXT PRIMARY KEY); INSERT INTO Account VALUES ('kept');")
            .unwrap();
        let stable = backup_path(&db, Channel::Stable);
        let taken = SystemTime::UNIX_EPOCH + Duration::from_secs(1_800_000_000);
        slim_copy::write_slim_copy(&source, &stable, taken).unwrap();
        let size = std::fs::metadata(&stable).unwrap().len();

        // The file does not hold the account, so within the bound it is left alone.
        assert_eq!(
            remove_account_within(&db, "removed", size),
            vec![(stable.clone(), Scrubbed::Unchanged)]
        );
        assert_eq!(
            remove_account_within(&db, "removed", size - 1),
            vec![(stable.clone(), Scrubbed::Deleted)]
        );
        assert!(!stable.exists());
    }

    /// Removing an account rewrites each backup without it, which needs room
    /// for one more copy. Without that room the backup, the only way back to
    /// 2.0.40, used to be deleted. It is now written over in place: whole,
    /// with its date, without the account or any byte of its sign-in.
    #[test]
    fn removing_an_account_on_a_full_disk_keeps_the_backup() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("gdl_conf.db");
        let source = Connection::open_in_memory().unwrap();
        source
            .execute_batch(
                "CREATE TABLE Account (uuid TEXT PRIMARY KEY, accessToken TEXT);
                 INSERT INTO Account VALUES ('kept', 'token-of-the-kept-account');
                 INSERT INTO Account VALUES ('removed', 'token-of-the-removed-account');",
            )
            .unwrap();
        let stable = backup_path(&db, Channel::Stable);
        let taken = SystemTime::UNIX_EPOCH + Duration::from_secs(1_800_000_000);
        slim_copy::write_slim_copy(&source, &stable, taken).unwrap();
        no_room::fill();

        assert_eq!(
            remove_account(&db, "removed"),
            vec![(stable.clone(), Scrubbed::Rewritten)]
        );

        assert_eq!(slim_copy::taken_at(&stable).unwrap(), Some(taken));
        let bytes = std::fs::read(&stable).unwrap();
        let holds = |text: &[u8]| bytes.windows(text.len()).any(|window| window == text);
        assert!(!holds(b"token-of-the-removed-account"));
        assert!(holds(b"token-of-the-kept-account"));
        let copy = load(&stable, LARGEST_BACKUP_READ).unwrap();
        let integrity: String = copy
            .query_row("PRAGMA integrity_check", [], |r| r.get(0))
            .unwrap();
        assert_eq!(integrity, "ok");
        let accounts: Vec<String> = copy
            .prepare("SELECT uuid FROM Account")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(accounts, ["kept"]);
        let names: Vec<String> = std::fs::read_dir(dir.path())
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(names.len(), 1, "{names:?}");
    }

    /// An update whose backup the full disk refused used to go ahead and run
    /// out of room part way, leaving a database neither build opened (and
    /// on macOS one called damaged). It now stops before changing anything,
    /// as a full disk, so the start-up screen asks for room.
    #[test]
    fn an_update_without_room_for_its_backup_changes_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("gdl_conf.db");
        let mut set = crate::get_migrations().0;
        set.migrations.truncate(25);
        let mut conn = Connection::open(&db).unwrap();
        set.to_latest(&mut conn).unwrap();
        set.migrations.push(crate::compat::MigrationDef {
            name: "26_add_widget",
            up_sql: "CREATE TABLE Widget (id INTEGER PRIMARY KEY);",
            down_sql: Some("DROP TABLE Widget;"),
            kind: crate::compat::MigrationKind::Additive,
            data_down: "full",
        });
        no_room::fill();

        let error = set
            .open_database(
                &mut conn,
                crate::database_open::OpenRequest {
                    db_path: &db,
                    this_build: Opener {
                        version: "2.2.0".into(),
                        migrations: 26,
                    },
                    now: SystemTime::UNIX_EPOCH + Duration::from_secs(1_800_000_000),
                    announce: &mut |_| {},
                },
            )
            .unwrap_err();

        assert!(
            matches!(
                &error,
                crate::db_error::DbError::Sqlite(rusqlite::Error::SqliteFailure(failure, _))
                    if failure.code == rusqlite::ErrorCode::DiskFull
            ),
            "{error:?}"
        );
        let version: i32 = conn
            .pragma_query_value(None, "user_version", |r| r.get(0))
            .unwrap();
        assert_eq!(version, 25);
    }
}
