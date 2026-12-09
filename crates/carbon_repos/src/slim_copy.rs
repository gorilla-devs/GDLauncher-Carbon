//! A small copy of the database: every object of its schema, its version and
//! migration history, and the rows of every table except the caches, which a
//! build refills on its own. It stays small however much the caches hold, so it
//! can be taken on every start that is about to change the database.

use crate::db_error::DbResult;
use rusqlite::Connection;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime};

/// Tables whose rows are copies of what the network or the disk already holds.
/// The copy keeps their definitions and leaves them empty.
pub const CACHE_TABLES: &[&str] = &[
    "AssetsMetaCache",
    "CurseForgeModCache",
    "CurseForgeModImageCache",
    "CurseForgeModpackCache",
    "CurseForgeModpackImageCache",
    "HTTPCache",
    "LocalModImageCache",
    "LwjglMetaCache",
    "ModFileCache",
    "ModMetadata",
    "ModrinthModCache",
    "ModrinthModImageCache",
    "ModrinthModpackCache",
    "ModrinthModpackImageCache",
    "ModrinthUpdateCache",
    "PartialVersionInfoCache",
    "ServerModFileCache",
    "VersionInfoCache",
    "WorldDatapackCache",
];

/// Tables whose rows the copy keeps. A table on neither list is kept too, so a
/// table added later is never dropped from the copy by accident; this list
/// exists so a test can make every table's side a deliberate choice.
pub const KEPT_TABLES: &[&str] = &[
    "Account",
    "ActiveDownloads",
    "AppConfiguration",
    "FrontendPreference",
    "Instance",
    "InstanceGroup",
    "Java",
    "JavaProfile",
    "Server",
    "ServerGroup",
    "Skin",
];

/// The name the copy is attached under on the source connection.
const SCHEMA: &str = "slim_copy";

/// `taken_at` is stored as seconds since 2020-01-01 UTC in the header's
/// 32-bit `application_id`, which lasts until 2156.
const EPOCH_2020: Duration = Duration::from_secs(1_577_836_800);

/// Byte offset of `application_id` in the SQLite file header.
const APPLICATION_ID_OFFSET: usize = 68;
pub(crate) const HEADER_MAGIC: &[u8; 16] = b"SQLite format 3\0";

/// Writes every object of `source`'s schema and the rows of every table not in
/// [`CACHE_TABLES`] to `target`, atomically: the copy is written under a name of
/// its own, synced, then renamed over `target`, so `target` is always either
/// the previous copy or a complete new one.
///
/// The rows come from one read of `source` as this connection sees it,
/// including what is still in its WAL. The source database is only read; the
/// connection's settings are put back as they were.
pub fn write_slim_copy(source: &Connection, target: &Path, taken_at: SystemTime) -> DbResult<()> {
    let temp = temp_path(target);
    // SQLite takes the file name as text. A path that is not valid Unicode
    // would be converted lossily and name another file, while the empty
    // placeholder here was renamed over the previous copy.
    let temp_name = temp.to_str().ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("{} is not a name SQLite can be given", temp.display()),
        )
    })?;
    match fs::remove_file(&temp) {
        Err(error) if error.kind() != io::ErrorKind::NotFound => return Err(error.into()),
        _ => {}
    }
    create_owner_only(&temp)?;
    let result = fill(source, temp_name, taken_at).and_then(|()| publish(&temp, target));
    if result.is_err() {
        let _ = fs::remove_file(&temp);
        let _ = fs::remove_file(journal_of(&temp));
    }
    result
}

/// When a slim copy was taken; `None` for a file that is not one, including a
/// missing file.
pub fn taken_at(copy: &Path) -> DbResult<Option<SystemTime>> {
    let mut header = [0u8; 100];
    match File::open(copy).and_then(|mut file| file.read_exact(&mut header)) {
        Ok(()) => {}
        Err(error)
            if matches!(
                error.kind(),
                io::ErrorKind::NotFound | io::ErrorKind::UnexpectedEof
            ) =>
        {
            return Ok(None);
        }
        Err(error) => return Err(error.into()),
    }
    if &header[..HEADER_MAGIC.len()] != HEADER_MAGIC {
        return Ok(None);
    }
    let id = &header[APPLICATION_ID_OFFSET..APPLICATION_ID_OFFSET + 4];
    let seconds = u32::from_be_bytes([id[0], id[1], id[2], id[3]]);
    if seconds == 0 {
        return Ok(None);
    }
    Ok(Some(
        SystemTime::UNIX_EPOCH + EPOCH_2020 + Duration::from_secs(seconds.into()),
    ))
}

/// The temporary file the calling thread writes a copy of `target` to:
/// `<target file name>.<process id>-<thread number>.tmp` in the same folder, so
/// the final rename never crosses a volume and two writers never share one.
pub fn temp_path(target: &Path) -> PathBuf {
    static NEXT_THREAD: AtomicU64 = AtomicU64::new(1);
    thread_local! {
        static THREAD: u64 = NEXT_THREAD.fetch_add(1, Ordering::Relaxed);
    }
    let thread = THREAD.with(|n| *n);
    let mut name = target.file_name().unwrap_or_default().to_os_string();
    name.push(format!(".{}-{thread}.tmp", std::process::id()));
    target.with_file_name(name)
}

/// Removes the temporary files of `target` that another process left, a start
/// that died before it could rename or remove them, together with any SQLite
/// journal left beside one. Files of this process are kept: another thread may
/// be writing.
pub fn remove_stale_temp(target: &Path) {
    let (Some(folder), Some(name)) = (target.parent(), target.file_name()) else {
        return;
    };
    let folder = if folder.as_os_str().is_empty() {
        Path::new(".")
    } else {
        folder
    };
    let Some(name) = name.to_str() else {
        return;
    };
    let prefix = format!("{name}.");
    let ours = std::process::id().to_string();
    let Ok(entries) = fs::read_dir(folder) else {
        return;
    };
    for entry in entries.flatten() {
        let file_name = entry.file_name();
        let Some(file_name) = file_name.to_str() else {
            continue;
        };
        let Some(rest) = file_name.strip_prefix(&prefix) else {
            continue;
        };
        let Some(middle) = rest
            .strip_suffix(".tmp")
            .or_else(|| rest.strip_suffix(".tmp-journal"))
        else {
            continue;
        };
        let pid = middle.split('-').next().unwrap_or_default();
        if pid == ours || !entry.file_type().is_ok_and(|t| t.is_file()) {
            continue;
        }
        if let Err(error) = fs::remove_file(entry.path()) {
            tracing::warn!(
                "Could not remove the stale temporary file {}: {error}",
                entry.path().display()
            );
        }
    }
}

fn create_owner_only(path: &Path) -> io::Result<()> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path).map(drop)
}

/// Attaches the empty file at `temp` to `source`, fills it, and detaches it,
/// leaving the connection's foreign key setting as it found it.
fn fill(source: &Connection, temp: &str, taken_at: SystemTime) -> DbResult<()> {
    // Rows go in table by table, so a child row may be inserted before its
    // parent, and a row whose parent is already gone in the source is copied
    // as it is rather than failing the copy.
    let foreign_keys: bool = source.pragma_query_value(None, "foreign_keys", |r| r.get(0))?;
    if foreign_keys {
        source.pragma_update(None, "foreign_keys", false)?;
    }
    let result = attach_and_copy(source, temp, taken_at);
    let restored = if foreign_keys {
        source.pragma_update(None, "foreign_keys", true)
    } else {
        Ok(())
    };
    result.and(restored.map_err(Into::into))
}

fn attach_and_copy(source: &Connection, temp: &str, taken_at: SystemTime) -> DbResult<()> {
    source.execute(&format!("ATTACH DATABASE ?1 AS {SCHEMA}"), [temp])?;
    let result = configure_and_copy(source, taken_at);
    let detached = source.execute_batch(&format!("DETACH DATABASE {SCHEMA}"));
    result.and(detached.map_err(Into::into))
}

fn configure_and_copy(source: &Connection, taken_at: SystemTime) -> DbResult<()> {
    // Set rather than assumed, so the copy is one plain file with no -wal or
    // -shm whatever defaults the connection carries.
    source.pragma_update(Some(SCHEMA), "journal_mode", "DELETE")?;
    let tx = source.unchecked_transaction()?;
    // The first read fixes the snapshot every later read in the transaction
    // sees, so schema, rows and version all come from one state of the source.
    let objects: Vec<(String, String, String)> = tx
        .prepare(
            "SELECT type, name, sql FROM main.sqlite_master
             WHERE sql IS NOT NULL AND substr(name, 1, 7) <> 'sqlite_'
             ORDER BY rowid",
        )?
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
        .collect::<Result<_, _>>()?;
    let user_version: i32 = tx.pragma_query_value(Some("main"), "user_version", |r| r.get(0))?;

    let tables = objects.iter().filter(|(kind, ..)| kind == "table");
    for (_, _, sql) in tables.clone() {
        tx.execute_batch(&qualified(sql)?)?;
    }
    for (_, name, _) in tables {
        if CACHE_TABLES.contains(&name.as_str()) {
            continue;
        }
        let name = quoted(name);
        tx.execute_batch(&format!(
            "INSERT INTO {SCHEMA}.{name} SELECT * FROM main.{name}"
        ))?;
    }
    let has_sequence: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM main.sqlite_master WHERE name = 'sqlite_sequence')",
        [],
        |r| r.get(0),
    )?;
    if has_sequence {
        // The inserts above recorded their own maximum ids; the source's
        // counters, cache tables' included, replace them so no id is reused.
        tx.execute_batch(&format!(
            "DELETE FROM {SCHEMA}.sqlite_sequence;
             INSERT INTO {SCHEMA}.sqlite_sequence SELECT * FROM main.sqlite_sequence;"
        ))?;
    }
    // Indexes after the rows, which builds each once instead of row by row.
    for (_, _, sql) in objects.iter().filter(|(kind, ..)| kind != "table") {
        tx.execute_batch(&qualified(sql)?)?;
    }
    tx.pragma_update(Some(SCHEMA), "user_version", user_version)?;
    tx.pragma_update(Some(SCHEMA), "application_id", stamp(taken_at))?;
    tx.commit()?;
    Ok(())
}

/// `taken_at` as the signed 32-bit value `application_id` holds; never 0,
/// which [`taken_at`] reads as "not a slim copy".
fn stamp(taken_at: SystemTime) -> i32 {
    let seconds = taken_at
        .duration_since(SystemTime::UNIX_EPOCH + EPOCH_2020)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let seconds = seconds.clamp(1, u64::from(u32::MAX)) as u32;
    i32::from_be_bytes(seconds.to_be_bytes())
}

/// `sql`, a statement as `sqlite_master` stores it, creating its object in the
/// attached copy instead of the main database. SQLite drops the schema name
/// again when it stores the statement, so the copy's schema text is the
/// source's. A statement whose name cannot be found is an error rather than
/// run unqualified, which would create the object in the source.
fn qualified(sql: &str) -> DbResult<String> {
    let name = name_offset(sql).ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::InvalidData,
            format!("cannot find the object name in: {sql}"),
        )
    })?;
    Ok(format!("{}{SCHEMA}.{}", &sql[..name], &sql[name..]))
}

/// Where the object name starts in `CREATE [UNIQUE] TABLE|INDEX|VIEW|TRIGGER
/// [IF NOT EXISTS] name ...`.
fn name_offset(sql: &str) -> Option<usize> {
    let mut at = after_word(sql, 0, "CREATE")?;
    at = after_word(sql, at, "UNIQUE").unwrap_or(at);
    at = ["TABLE", "INDEX", "VIEW", "TRIGGER"]
        .iter()
        .find_map(|kind| after_word(sql, at, kind))?;
    if let Some(after_if) = after_word(sql, at, "IF") {
        at = after_word(sql, after_word(sql, after_if, "NOT")?, "EXISTS")?;
    }
    let rest = &sql[at..];
    Some(at + rest.len() - rest.trim_start().len())
}

/// The offset just past `word` when it is the next word of `sql` from `at`,
/// in any case.
fn after_word(sql: &str, at: usize, word: &str) -> Option<usize> {
    let rest = &sql[at..];
    let start = at + rest.len() - rest.trim_start().len();
    let end = start + word.len();
    let candidate = sql.get(start..end)?;
    let boundary = sql[end..].starts_with(|c: char| c.is_whitespace() || c == '"');
    (candidate.eq_ignore_ascii_case(word) && boundary).then_some(end)
}

fn quoted(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

fn journal_of(path: &Path) -> PathBuf {
    let mut name = path.as_os_str().to_os_string();
    name.push("-journal");
    PathBuf::from(name)
}

/// Makes the finished copy durable, then puts it in place.
fn publish(temp: &Path, target: &Path) -> DbResult<()> {
    {
        // Windows flushes a file (FlushFileBuffers) only through a handle with
        // write access, so a read-only handle fails every sync there. Opened
        // without truncate or create, the copy is left byte for byte. SQLite
        // holds no handle on it any more: the copy was detached before this.
        // The handle is closed before the rename, which Windows refuses while
        // the file is open.
        let file = OpenOptions::new().write(true).open(temp)?;
        sync_file(&file)?;
    }
    fs::rename(temp, target)?;
    sync_folder(target)?;
    Ok(())
}

// The syncs below behave as `carbon_app::util::durable` does, which explains
// each case in full; this crate cannot depend on it.

/// Flushes `file` to its drive. On Apple platforms std's `sync_all` is
/// F_FULLFSYNC, which network shares refuse; a plain `fsync` is used there.
fn sync_file(file: &File) -> io::Result<()> {
    if cfg!(target_vendor = "apple") {
        full_or_plain(|| file.sync_all(), || plain_fsync(file))
    } else {
        file.sync_all()
    }
}

/// Tries the full flush and falls back to the plain one when the volume says
/// it does not do that kind of sync. Any other error is the answer.
fn full_or_plain(
    full: impl FnOnce() -> io::Result<()>,
    plain: impl FnOnce() -> io::Result<()>,
) -> io::Result<()> {
    match full() {
        Err(error) if sync_unsupported(&error) => {
            tracing::debug!("The drive refused a full flush ({error}); using a plain fsync");
            plain()
        }
        result => result,
    }
}

/// The volume says it does not do this kind of sync, rather than that the
/// data did not reach the drive.
fn sync_unsupported(error: &io::Error) -> bool {
    #[cfg(unix)]
    {
        error.raw_os_error().is_some_and(|code| {
            [
                libc::EINVAL,
                libc::ENOTSUP,
                libc::EOPNOTSUPP,
                libc::ENOTTY,
                libc::ENOSYS,
            ]
            .contains(&code)
        })
    }
    #[cfg(not(unix))]
    {
        let _ = error;
        false
    }
}

#[cfg(unix)]
fn plain_fsync(file: &File) -> io::Result<()> {
    use std::os::fd::AsRawFd;
    loop {
        // SAFETY: `file` owns the descriptor and outlives the call.
        if unsafe { libc::fsync(file.as_raw_fd()) } == 0 {
            return Ok(());
        }
        let error = io::Error::last_os_error();
        if error.kind() != io::ErrorKind::Interrupted {
            return Err(error);
        }
    }
}

#[cfg(not(unix))]
fn plain_fsync(file: &File) -> io::Result<()> {
    file.sync_all()
}

/// Makes the rename durable. A volume that does not sync folders leaves it to
/// the system.
#[cfg(unix)]
fn sync_folder(target: &Path) -> io::Result<()> {
    let folder = match target.parent() {
        Some(folder) if !folder.as_os_str().is_empty() => folder,
        _ => Path::new("."),
    };
    // A folder can only be opened for reading; unix syncs it through that.
    match sync_file(&File::open(folder)?) {
        Err(error) if folder_sync_unsupported(&error) => {
            tracing::debug!(
                "{} does not support folder syncs ({error}); its entries are left to the system",
                folder.display()
            );
            Ok(())
        }
        result => result,
    }
}

#[cfg(not(unix))]
fn sync_folder(_target: &Path) -> io::Result<()> {
    Ok(())
}

/// The volume says it does not sync folders, rather than that the data did
/// not reach the drive (EBADF on some systems for a folder opened read-only).
#[cfg(unix)]
fn folder_sync_unsupported(error: &io::Error) -> bool {
    sync_unsupported(error) || error.raw_os_error() == Some(libc::EBADF)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn qualified_puts_the_schema_before_the_name() {
        assert_eq!(
            qualified("CREATE TABLE \"Account\" (\"uuid\" TEXT)").unwrap(),
            "CREATE TABLE slim_copy.\"Account\" (\"uuid\" TEXT)"
        );
        assert_eq!(
            qualified("CREATE TABLE IF NOT EXISTS _migrations (version INTEGER)").unwrap(),
            "CREATE TABLE IF NOT EXISTS slim_copy._migrations (version INTEGER)"
        );
        assert_eq!(
            qualified("CREATE UNIQUE INDEX \"A_b_key\" ON \"A\"(\"b\")").unwrap(),
            "CREATE UNIQUE INDEX slim_copy.\"A_b_key\" ON \"A\"(\"b\")"
        );
        assert_eq!(
            qualified("CREATE INDEX \"A_c_idx\" ON \"A\"(\"c\")").unwrap(),
            "CREATE INDEX slim_copy.\"A_c_idx\" ON \"A\"(\"c\")"
        );
    }

    #[test]
    fn a_statement_without_a_name_is_not_run_unqualified() {
        assert!(qualified("CREATE VIRTUAL TABLE t USING fts5(x)").is_err());
        assert!(qualified("CREATE TABLE IF EXISTS t (x)").is_err());
    }

    #[test]
    fn a_time_before_2020_still_marks_the_file_as_a_copy() {
        assert_eq!(stamp(SystemTime::UNIX_EPOCH), 1);
    }

    fn os_error(code: i32) -> io::Result<()> {
        Err(io::Error::from_raw_os_error(code))
    }

    /// The macOS SMB client refuses F_FULLFSYNC with ENOTSUP: the plain
    /// fsync it still supports is used instead, and its answer counts.
    #[cfg(unix)]
    #[test]
    fn a_refused_full_flush_falls_back_to_a_plain_fsync() {
        for refusal in [
            libc::ENOTSUP,
            libc::EOPNOTSUPP,
            libc::ENOTTY,
            libc::EINVAL,
            libc::ENOSYS,
        ] {
            let mut plain = false;
            full_or_plain(
                || os_error(refusal),
                || {
                    plain = true;
                    Ok(())
                },
            )
            .unwrap();
            assert!(plain, "errno {refusal}");
        }
        let error = full_or_plain(|| os_error(libc::ENOTSUP), || os_error(libc::EIO)).unwrap_err();
        assert_eq!(error.raw_os_error(), Some(libc::EIO));
    }

    /// A real write error is not hidden behind a plain fsync that might
    /// report success.
    #[cfg(unix)]
    #[test]
    fn a_failed_full_flush_is_not_retried() {
        for failure in [libc::EIO, libc::ENOSPC, libc::EDQUOT, libc::EBADF] {
            let error = full_or_plain(
                || os_error(failure),
                || panic!("errno {failure} must not fall back"),
            )
            .unwrap_err();
            assert_eq!(error.raw_os_error(), Some(failure));
        }
        full_or_plain(|| Ok(()), || panic!("a supported flush is enough")).unwrap();
    }

    /// A folder the volume will not sync is left to the system; a real I/O
    /// error is not.
    #[cfg(unix)]
    #[test]
    fn which_folder_sync_errors_are_tolerated() {
        for refusal in [
            libc::EINVAL,
            libc::ENOTSUP,
            libc::EOPNOTSUPP,
            libc::ENOTTY,
            libc::ENOSYS,
            libc::EBADF,
        ] {
            assert!(
                folder_sync_unsupported(&io::Error::from_raw_os_error(refusal)),
                "errno {refusal}"
            );
        }
        for failure in [libc::EIO, libc::ENOSPC, libc::EACCES] {
            assert!(
                !folder_sync_unsupported(&io::Error::from_raw_os_error(failure)),
                "errno {failure}"
            );
        }
    }

    /// The copy is synced through a handle that can write, which Windows
    /// requires, and opening it so leaves every byte in place.
    #[test]
    fn the_finished_copy_is_synced_and_published_whole() {
        let dir = tempfile::tempdir().unwrap();
        let temp = dir.path().join("copy.tmp");
        let target = dir.path().join("copy.db");
        std::fs::write(&temp, b"the whole copy").unwrap();
        publish(&temp, &target).unwrap();
        assert_eq!(std::fs::read(&target).unwrap(), b"the whole copy");
        assert!(!temp.exists());
        let file = OpenOptions::new().write(true).open(&target).unwrap();
        sync_file(&file).unwrap();
        plain_fsync(&file).unwrap();
        drop(file);
        assert_eq!(std::fs::read(&target).unwrap(), b"the whole copy");
    }
}
