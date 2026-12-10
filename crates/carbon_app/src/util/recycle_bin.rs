//! Moves what the user deletes to the Recycle Bin, as the "Deletion through
//! Recycle Bin" setting asks, so it can be taken back out.

use anyhow::anyhow;
use std::path::{Path, PathBuf};

/// How a user's Delete takes a file or folder away.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Removal {
    /// Erased.
    Permanent,
    /// Moved to the Recycle Bin.
    RecycleBin,
}

impl Removal {
    /// What the "Deletion through Recycle Bin" setting asks for.
    pub(crate) fn from_setting(deletion_through_recycle_bin: bool) -> Self {
        if deletion_through_recycle_bin {
            Self::RecycleBin
        } else {
            Self::Permanent
        }
    }
}

/// The Recycle Bin had no room for what it was asked to take: the disk is
/// full (on Linux the bin first writes a note beside each item).
#[derive(Debug)]
struct NoRoom;

impl std::fmt::Display for NoRoom {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("the disk is full")
    }
}

/// The Recycle Bin refused `path` because the disk is full. Its token,
/// passed to [`allow_delete_for_good`], lets the same delete erase it once:
/// the player's "Delete for good" on the notice.
#[derive(Debug)]
pub(crate) struct RecycleBinFull {
    path: PathBuf,
    pub(crate) token: String,
}

impl std::fmt::Display for RecycleBinFull {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "Nothing was deleted, because the disk is full and the Recycle Bin cannot take {}.",
            self.path.display()
        )
    }
}

impl std::error::Error for RecycleBinFull {}

impl crate::error::FeErrorCode for RecycleBinFull {
    fn error_code(&self) -> &'static str {
        "RECYCLE_BIN_FULL"
    }

    fn error_data(&self) -> Option<serde_json::Value> {
        Some(serde_json::json!({
            "token": self.token,
            "name": self
                .path
                .file_name()
                .map(|name| name.to_string_lossy().into_owned())
                .unwrap_or_else(|| self.path.display().to_string()),
        }))
    }
}

/// How long a "Delete for good" stays open: the notice's button sends the
/// delete again at once.
const ALLOWED_FOR: std::time::Duration = std::time::Duration::from_secs(10 * 60);

/// Tokens of full-disk refusals not yet acted on, and the paths the player
/// allowed to erase, each with when.
#[derive(Default)]
struct DeleteForGood {
    refused: std::collections::HashMap<String, (PathBuf, std::time::Instant)>,
    allowed: std::collections::HashMap<PathBuf, std::time::Instant>,
}

impl DeleteForGood {
    fn forget_stale(&mut self) {
        self.refused.retain(|_, (_, at)| at.elapsed() < ALLOWED_FOR);
        self.allowed.retain(|_, at| at.elapsed() < ALLOWED_FOR);
    }
}

static DELETE_FOR_GOOD: std::sync::LazyLock<std::sync::Mutex<DeleteForGood>> =
    std::sync::LazyLock::new(Default::default);

fn delete_for_good() -> std::sync::MutexGuard<'static, DeleteForGood> {
    DELETE_FOR_GOOD
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// The player's "Delete for good" on full-disk refusals: the next delete of
/// each refused path erases it instead of asking the Recycle Bin. How many
/// of `tokens` were open.
pub(crate) fn allow_delete_for_good(tokens: &[String]) -> usize {
    let mut state = delete_for_good();
    state.forget_stale();
    let mut allowed = 0;
    for token in tokens {
        if let Some((path, _)) = state.refused.remove(token) {
            state.allowed.insert(path, std::time::Instant::now());
            allowed += 1;
        }
    }
    allowed
}

/// Whether the player allowed `path` to be erased; the permission is spent.
fn take_permission(path: &Path) -> bool {
    let mut state = delete_for_good();
    state.forget_stale();
    state.allowed.remove(path).is_some()
}

fn erase(path: &Path) -> anyhow::Result<()> {
    if std::fs::symlink_metadata(path)?.is_dir() {
        std::fs::remove_dir_all(path)?;
    } else {
        std::fs::remove_file(path)?;
    }
    Ok(())
}

/// Tells the user the Recycle Bin refused `path`, that it is still there, and
/// how to delete it without the Recycle Bin.
fn refusal(path: &Path, error: &anyhow::Error) -> anyhow::Error {
    if error.downcast_ref::<NoRoom>().is_some() {
        let token = uuid::Uuid::new_v4().to_string();
        let mut state = delete_for_good();
        state.forget_stale();
        state.refused.insert(
            token.clone(),
            (path.to_path_buf(), std::time::Instant::now()),
        );
        return anyhow::Error::new(RecycleBinFull {
            path: path.to_path_buf(),
            token,
        });
    }
    anyhow!(
        "Nothing was deleted, because {} could not be moved to the Recycle Bin: {error}. To delete it for good instead, turn off \"Deletion through Recycle Bin\" in the General settings and delete it again.",
        path.display()
    )
}

fn is_gone(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_err_and(|error| error.kind() == std::io::ErrorKind::NotFound)
}

/// Moves `path` to the Recycle Bin with everything in it. One already gone
/// is fine.
pub(crate) async fn move_to_recycle_bin(path: PathBuf) -> anyhow::Result<()> {
    tokio::task::spawn_blocking(move || move_to_recycle_bin_blocking(&path)).await?
}

/// [`move_to_recycle_bin`] on the calling thread.
pub(crate) fn move_to_recycle_bin_blocking(path: &Path) -> anyhow::Result<()> {
    if is_gone(path) {
        return Ok(());
    }
    if take_permission(path) {
        return erase(path);
    }
    send_to_bin(std::slice::from_ref(&path.to_path_buf())).map_err(|error| refusal(path, &error))
}

/// Moves every one of `paths` to the Recycle Bin in one request, which is one
/// Finder operation on macOS instead of one each. When the request fails some
/// of them may have been moved and others not: the result has, in the order
/// of `paths`, the error for each one still in its place.
pub(crate) async fn move_all_to_recycle_bin(paths: Vec<PathBuf>) -> Vec<anyhow::Result<()>> {
    let count = paths.len();
    let moved = tokio::task::spawn_blocking(move || {
        // What the player allowed to erase is erased, and its result kept.
        let erased: Vec<Option<anyhow::Result<()>>> = paths
            .iter()
            .map(|path| (!is_gone(path) && take_permission(path)).then(|| erase(path)))
            .collect();
        let present: Vec<PathBuf> = paths
            .iter()
            .zip(&erased)
            .filter(|(path, erased)| erased.is_none() && !is_gone(path))
            .map(|(path, _)| path.clone())
            .collect();
        let sent = if present.is_empty() {
            Ok(())
        } else {
            send_to_bin(&present)
        };
        paths
            .iter()
            .zip(erased)
            .map(|(path, erased)| match (erased, &sent) {
                (Some(result), _) => result,
                (None, Ok(())) => Ok(()),
                (None, Err(_)) if is_gone(path) => Ok(()),
                (None, Err(error)) => Err(refusal(path, error)),
            })
            .collect::<Vec<_>>()
    })
    .await;
    match moved {
        Ok(results) => results,
        Err(error) => (0..count)
            .map(|_| Err(anyhow!("Nothing was deleted: {error}")))
            .collect(),
    }
}

/// The system's Recycle Bin. On macOS the system moves items to the Trash
/// itself: asking Finder to (the library's default) needs the player's
/// permission to control Finder, which nothing asked for, and without it
/// every delete waited 120 s and failed. Finder's "Put Back" is not offered
/// for such items; they can be dragged out of the Trash.
pub(crate) fn recycle_bin() -> trash::TrashContext {
    #[cfg_attr(not(target_os = "macos"), allow(unused_mut))]
    let mut context = trash::TrashContext::default();
    #[cfg(target_os = "macos")]
    {
        use trash::macos::{DeleteMethod, TrashContextExtMacos};
        context.set_delete_method(DeleteMethod::NsFileManager);
    }
    context
}

/// Whether the Recycle Bin refused because the disk is full.
#[cfg_attr(test, allow(dead_code))]
fn has_no_room(error: &trash::Error) -> bool {
    let storage_full = |source: &std::io::Error| source.kind() == std::io::ErrorKind::StorageFull;
    match error {
        #[cfg(all(
            unix,
            not(target_os = "macos"),
            not(target_os = "ios"),
            not(target_os = "android")
        ))]
        trash::Error::FileSystem { source, .. } => storage_full(source),
        trash::Error::Os { code, .. } => storage_full(&std::io::Error::from_raw_os_error(*code)),
        _ => false,
    }
}

/// On Linux a full disk leaves the bin's note for the refused item empty in
/// its `info` folder: it lists nothing and gives the next item of that name
/// another name in the bin. Removed when it is still empty.
#[cfg_attr(test, allow(dead_code))]
fn remove_empty_note(error: &trash::Error) {
    #[cfg(all(
        unix,
        not(target_os = "macos"),
        not(target_os = "ios"),
        not(target_os = "android")
    ))]
    if let trash::Error::FileSystem { path, .. } = error
        && path
            .extension()
            .is_some_and(|extension| extension == "trashinfo")
        && std::fs::symlink_metadata(path).is_ok_and(|meta| meta.is_file() && meta.len() == 0)
    {
        let _ = std::fs::remove_file(path);
    }
    #[cfg(not(all(
        unix,
        not(target_os = "macos"),
        not(target_os = "ios"),
        not(target_os = "android")
    )))]
    let _ = error;
}

#[cfg(not(test))]
fn send_to_bin(paths: &[PathBuf]) -> anyhow::Result<()> {
    recycle_bin().delete_all(paths).map_err(|error| {
        let no_room = has_no_room(&error);
        if no_room {
            remove_empty_note(&error);
        }
        let error = anyhow::Error::new(error);
        if no_room {
            error.context(NoRoom)
        } else {
            error
        }
    })
}

/// Where tests find what was deleted: a folder two levels above it (beside
/// `servers` for a server, beside `mods` or `saves` for an addon), never the
/// Recycle Bin of whoever runs them. A file in that place makes the Recycle
/// Bin refuse.
#[cfg(test)]
pub(crate) fn bin_under_test(path: &Path) -> PathBuf {
    path.parent()
        .and_then(Path::parent)
        .expect("what tests delete is two folders deep")
        .join("recycle-bin-under-test")
}

/// What a file in place of the bin under test holds to have it answer as a
/// full disk does; any other file has it refuse for another reason.
#[cfg(test)]
pub(crate) const FULL_BIN_UNDER_TEST: &[u8] = b"full";

#[cfg(test)]
fn send_to_bin(paths: &[PathBuf]) -> anyhow::Result<()> {
    for path in paths {
        let bin = bin_under_test(path);
        if std::fs::read(&bin).is_ok_and(|content| content == FULL_BIN_UNDER_TEST) {
            let full =
                std::io::Error::new(std::io::ErrorKind::StorageFull, "No space left on device");
            return Err(anyhow::Error::new(full).context(NoRoom));
        }
        std::fs::create_dir_all(&bin)?;
        let name = path.file_name().expect("a deleted entry has a name");
        std::fs::rename(path, bin.join(name))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Not through Finder, which needs a permission nothing asks for.
    #[cfg(target_os = "macos")]
    #[test]
    fn the_mac_trash_needs_no_finder() {
        use trash::macos::{DeleteMethod, TrashContextExtMacos};
        assert!(matches!(
            recycle_bin().delete_method(),
            DeleteMethod::NsFileManager
        ));
    }

    #[tokio::test]
    async fn moves_one_entry_and_is_fine_with_one_already_gone() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("mods").join("a.jar");
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, b"a").unwrap();

        move_to_recycle_bin(file.clone()).await.unwrap();
        assert!(!file.exists());
        assert_eq!(
            std::fs::read(bin_under_test(&file).join("a.jar")).unwrap(),
            b"a"
        );
        move_to_recycle_bin(file).await.unwrap();
    }

    #[tokio::test]
    async fn a_refusal_says_nothing_was_deleted_and_how_to_delete_for_good() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("mods").join("a.jar");
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, b"a").unwrap();
        std::fs::write(bin_under_test(&file), b"").unwrap();

        let error = move_to_recycle_bin(file.clone())
            .await
            .unwrap_err()
            .to_string();
        assert!(error.contains("Nothing was deleted"), "{error}");
        assert!(error.contains("a.jar"), "{error}");
        assert!(error.contains("turn off"), "{error}");
        assert!(file.exists());
    }

    /// A bin under test that answers as a full disk does.
    fn fill_bin(path: &Path) {
        std::fs::write(bin_under_test(path), FULL_BIN_UNDER_TEST).unwrap();
    }

    fn addon(dir: &Path, name: &str) -> PathBuf {
        let file = dir.join("mods").join(name);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, b"a").unwrap();
        file
    }

    fn full_bin_refusal(error: &anyhow::Error) -> &RecycleBinFull {
        error
            .downcast_ref::<RecycleBinFull>()
            .unwrap_or_else(|| panic!("not a full-disk refusal: {error:#}"))
    }

    #[tokio::test]
    async fn a_full_disk_refusal_says_so_and_carries_a_token() {
        let dir = tempfile::tempdir().unwrap();
        let file = addon(dir.path(), "a.jar");
        fill_bin(&file);

        let error = move_to_recycle_bin(file.clone()).await.unwrap_err();
        let refusal = full_bin_refusal(&error);
        let text = error.to_string();
        assert!(text.contains("Nothing was deleted"), "{text}");
        assert!(text.contains("disk is full"), "{text}");
        assert!(text.contains("a.jar"), "{text}");
        assert!(!text.contains("turn off"), "{text}");
        use crate::error::FeErrorCode;
        assert_eq!(refusal.error_code(), "RECYCLE_BIN_FULL");
        let data = refusal.error_data().unwrap();
        assert_eq!(data["token"], refusal.token.as_str());
        assert_eq!(data["name"], "a.jar");
        assert!(file.exists());
    }

    #[tokio::test]
    async fn the_token_lets_the_same_delete_erase_it_once() {
        let dir = tempfile::tempdir().unwrap();
        let file = addon(dir.path(), "a.jar");
        fill_bin(&file);
        let error = move_to_recycle_bin(file.clone()).await.unwrap_err();
        let token = full_bin_refusal(&error).token.clone();

        assert_eq!(allow_delete_for_good(&[token.clone()]), 1);
        move_to_recycle_bin(file.clone()).await.unwrap();
        assert!(!file.exists());

        // Once: a new file in its place goes to the bin again, and the
        // token is spent.
        std::fs::write(&file, b"b").unwrap();
        full_bin_refusal(&move_to_recycle_bin(file.clone()).await.unwrap_err());
        assert!(file.exists());
        assert_eq!(allow_delete_for_good(&[token]), 0);
    }

    #[tokio::test]
    async fn an_unknown_token_allows_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let file = addon(dir.path(), "a.jar");
        fill_bin(&file);
        full_bin_refusal(&move_to_recycle_bin(file.clone()).await.unwrap_err());

        assert_eq!(allow_delete_for_good(&["made-up".to_string()]), 0);
        full_bin_refusal(&move_to_recycle_bin(file.clone()).await.unwrap_err());
        assert!(file.exists());
    }

    /// Only what the player allowed is erased; the rest of a selection still
    /// goes to the bin.
    #[tokio::test]
    async fn a_selection_erases_only_what_was_allowed() {
        let dir = tempfile::tempdir().unwrap();
        let allowed = addon(dir.path(), "a.jar");
        let folder = dir.path().join("mods").join("pack");
        std::fs::create_dir_all(folder.join("inner")).unwrap();
        std::fs::write(folder.join("inner").join("x"), b"x").unwrap();
        fill_bin(&allowed);

        let results = move_all_to_recycle_bin(vec![allowed.clone(), folder.clone()]).await;
        let tokens: Vec<String> = results
            .iter()
            .map(|result| full_bin_refusal(result.as_ref().unwrap_err()).token.clone())
            .collect();
        assert_ne!(tokens[0], tokens[1]);
        assert_eq!(allow_delete_for_good(&tokens), 2);
        let other = addon(dir.path(), "b.jar");

        let results =
            move_all_to_recycle_bin(vec![allowed.clone(), folder.clone(), other.clone()]).await;
        assert!(results[0].is_ok() && results[1].is_ok());
        assert!(!allowed.exists() && !folder.exists());
        full_bin_refusal(results[2].as_ref().unwrap_err());
        assert!(other.exists());
    }

    /// The system's bin on Linux reports a full disk as a file system error.
    #[cfg(all(unix, not(target_os = "macos")))]
    #[test]
    fn a_full_disk_is_told_from_other_failures() {
        let full = trash::Error::FileSystem {
            path: PathBuf::from("/x"),
            source: std::io::Error::from_raw_os_error(libc::ENOSPC),
        };
        let denied = trash::Error::FileSystem {
            path: PathBuf::from("/x"),
            source: std::io::Error::from_raw_os_error(libc::EACCES),
        };
        assert!(has_no_room(&full));
        assert!(!has_no_room(&denied));
    }

    /// The empty note a full disk leaves in the bin goes; one with content,
    /// or any other file, stays.
    #[cfg(all(unix, not(target_os = "macos")))]
    #[test]
    fn the_empty_note_a_full_disk_leaves_is_removed() {
        let dir = tempfile::tempdir().unwrap();
        let full_at = |path: &Path| trash::Error::FileSystem {
            path: path.to_path_buf(),
            source: std::io::Error::from_raw_os_error(libc::ENOSPC),
        };
        let empty = dir.path().join("a.jar.trashinfo");
        let written = dir.path().join("b.jar.trashinfo");
        let other = dir.path().join("c.jar");
        std::fs::write(&empty, b"").unwrap();
        std::fs::write(&written, b"[Trash Info]").unwrap();
        std::fs::write(&other, b"").unwrap();

        for path in [&empty, &written, &other] {
            remove_empty_note(&full_at(path));
        }
        assert!(!empty.exists());
        assert!(written.exists() && other.exists());
    }

    /// A request that fails part way reports each entry by where it is now.
    #[tokio::test]
    async fn a_request_that_fails_part_way_reports_each_entry_by_itself() {
        let dir = tempfile::tempdir().unwrap();
        let moved = dir.path().join("mods").join("a.jar");
        let gone = dir.path().join("mods").join("gone.jar");
        // Two levels below another folder, whose Recycle Bin refuses.
        let refused = dir.path().join("other").join("mods").join("b.jar");
        for file in [&moved, &refused] {
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, b"x").unwrap();
        }
        std::fs::write(bin_under_test(&refused), b"").unwrap();

        let results =
            move_all_to_recycle_bin(vec![moved.clone(), gone.clone(), refused.clone()]).await;

        assert!(results[0].is_ok() && !moved.exists());
        assert!(results[1].is_ok());
        let error = results[2].as_ref().unwrap_err().to_string();
        assert!(error.contains("b.jar"), "{error}");
        assert!(refused.exists());

        let all = move_all_to_recycle_bin(vec![gone]).await;
        assert!(all.iter().all(Result::is_ok));
    }
}
