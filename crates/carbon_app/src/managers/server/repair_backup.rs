//! Keeps what Repair replaces until the reinstall has succeeded, so a Repair
//! that fails (offline, the platform down, the pack withdrawn, the launcher
//! closed) leaves the server as it was instead of without mods and jars.
//!
//! The entries are moved into a folder inside the server's data folder, which
//! is the same volume, so nothing is copied. That folder existing means a
//! Repair did not finish; [`restore`] puts it back.

use anyhow::Context;
use std::path::Path;
use tracing::{info, warn};

const FOLDERS: [&str; 3] = ["mods", "libraries", "defaultconfigs"];
const FILES: [&str; 1] = ["launch_config.json"];
const BACKUP: &str = ".gdl-repair-backup";
/// A backup whose Repair succeeded, on its way to being deleted.
const DISCARDED: &str = ".gdl-repair-backup.done";
/// Written inside the backup once every entry is in it. Until then nothing
/// of the new install exists and the entries left in place are the old ones.
const COMPLETE: &str = ".complete";
/// Written beside the backup once the Repair has succeeded, before anything
/// is deleted: while it exists the backup is only ever cleaned up, never put
/// back. Beside it, so a backup folder that takes no new file is marked too.
const SUCCEEDED: &str = ".gdl-repair-backup.succeeded";
/// What a failed Repair had installed, moved out of the way so the old
/// install can come back where deletes are refused; only ever deleted, and
/// what cannot be deleted never stops a later Repair.
const FAILED: &str = ".gdl-repair-failed";

/// The fixed names Repair replaces (it also replaces every jar at the root).
pub(super) fn replaced_names() -> impl Iterator<Item = &'static str> {
    FOLDERS.into_iter().chain(FILES)
}

fn exists(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_ok()
}

/// Removes a folder or file. A link, or a junction on Windows, is removed
/// itself and what it points to is kept.
fn remove_entry(path: &Path) -> std::io::Result<()> {
    let meta = match std::fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
    };
    if meta.file_type().is_symlink() {
        #[cfg(windows)]
        {
            use std::os::windows::fs::FileTypeExt;
            if meta.file_type().is_symlink_dir() {
                return std::fs::remove_dir(path);
            }
        }
        return std::fs::remove_file(path);
    }
    if meta.is_dir() {
        std::fs::remove_dir_all(path)
    } else {
        std::fs::remove_file(path)
    }
}

/// What Repair replaces of the entries now in `data_path`.
fn replaced_entries(data_path: &Path) -> anyhow::Result<Vec<String>> {
    let mut names: Vec<String> = replaced_names()
        .filter(|name| exists(&data_path.join(name)))
        .map(str::to_string)
        .collect();
    for entry in std::fs::read_dir(data_path).context("Failed to read server data dir")? {
        let path = entry?.path();
        let jar = path.is_file()
            && path
                .extension()
                .is_some_and(|extension| extension.eq_ignore_ascii_case("jar"));
        if let (true, Some(name)) = (jar, path.file_name().and_then(|name| name.to_str())) {
            names.push(name.to_string());
        }
    }
    Ok(names)
}

/// Whether `live` could not be moved because it is on another volume than
/// the server's folder (another drive mounted at that name), where a move
/// cannot reach.
fn on_another_volume(live: &Path, data_path: &Path, error: &std::io::Error) -> bool {
    if error.kind() == std::io::ErrorKind::CrossesDevices {
        return true;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if let (Ok(entry), Ok(folder)) = (
            std::fs::symlink_metadata(live),
            std::fs::metadata(data_path),
        ) {
            return entry.dev() != folder.dev();
        }
    }
    false
}

/// Moves what Repair replaces out of the way. Call [`restore`] first: a
/// backup from an earlier Repair must not be there. When an entry cannot be
/// moved, this stops before anything is deleted; [`restore`] then puts back
/// what was already moved.
pub(super) fn set_aside(data_path: &Path) -> anyhow::Result<()> {
    let backup = data_path.join(BACKUP);
    std::fs::create_dir(&backup).context("Failed to create the Repair backup folder")?;
    for name in replaced_entries(data_path)? {
        let live = data_path.join(&name);
        if let Err(error) = std::fs::rename(&live, backup.join(&name)) {
            if !on_another_volume(&live, data_path, &error) {
                return Err(error).with_context(|| {
                    format!("Repair stopped before changing anything: {name} could not be moved")
                });
            }
            // Another volume mounted at this name. Repair still goes ahead,
            // as it did before.
            warn!("Repair could not keep {}: {error}", live.display());
            remove_entry(&live).with_context(|| format!("Failed to wipe {}", live.display()))?;
        }
    }
    std::fs::write(backup.join(COMPLETE), b"")
        .context("Failed to complete the Repair backup folder")?;
    Ok(())
}

/// Deletes `path` and what is in it, as much of it as can be deleted.
/// Returns the first file or folder that could not be.
fn clear(path: &Path) -> Result<(), std::path::PathBuf> {
    let meta = match std::fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(_) => return Err(path.to_path_buf()),
    };
    if meta.is_dir() && !meta.file_type().is_symlink() {
        let mut held = None;
        match std::fs::read_dir(path) {
            Ok(entries) => {
                for entry in entries.flatten() {
                    if let Err(entry) = clear(&entry.path()) {
                        held.get_or_insert(entry);
                    }
                }
            }
            Err(_) => {
                held.get_or_insert(path.to_path_buf());
            }
        }
        if let Some(held) = held {
            return Err(held);
        }
    }
    remove_entry(path).map_err(|_| path.to_path_buf())
}

/// `name` in `folder`, or `name.1`, `name.2`... when what an earlier Repair
/// left there could not be deleted.
fn unused(folder: &Path, name: &str) -> std::path::PathBuf {
    (0..)
        .map(|n| match n {
            0 => folder.join(name),
            n => folder.join(format!("{name}.{n}")),
        })
        .find(|path| !exists(path))
        .expect("a free name")
}

fn still_held(data_path: &Path, held: &Path) -> anyhow::Error {
    let shown = [BACKUP, DISCARDED]
        .iter()
        .find_map(|folder| held.strip_prefix(data_path.join(folder)).ok())
        .filter(|shown| !shown.as_os_str().is_empty())
        .unwrap_or(held);
    anyhow::anyhow!(
        "Repair can't start yet: another program has {} from the last Repair open. Close it and try again.",
        shown.display()
    )
}

/// Deletes what is left of Repairs that ended: the backup of one that
/// succeeded (renamed for deletion, or marked when it could not be renamed)
/// and what one that failed had installed. None of it is ever put back.
fn clean_up(data_path: &Path) -> anyhow::Result<()> {
    if let Err(held) = clear(&data_path.join(FAILED)) {
        warn!(
            "What a failed Repair installed is deleted later: {} could not be deleted",
            held.display()
        );
    }
    clear(&data_path.join(DISCARDED)).map_err(|held| still_held(data_path, &held))?;
    let succeeded = data_path.join(SUCCEEDED);
    if !exists(&succeeded) {
        return Ok(());
    }
    // The mark goes last, so whatever is still held stays marked.
    clear(&data_path.join(BACKUP)).map_err(|held| still_held(data_path, &held))?;
    Ok(std::fs::remove_file(&succeeded)?)
}

/// Deletes the backup of a Repair that succeeded. What another program still
/// holds stays until a later start or Repair; the new install is kept either
/// way.
pub(super) fn discard(data_path: &Path) -> anyhow::Result<()> {
    let backup = data_path.join(BACKUP);
    if exists(&backup) {
        // From here on this backup is only ever deleted, never put back,
        // even when the steps below are refused or cut short.
        let marked = std::fs::write(data_path.join(SUCCEEDED), b"");
        let _ = clear(&data_path.join(DISCARDED));
        match std::fs::rename(&backup, data_path.join(DISCARDED)) {
            Ok(()) => {}
            Err(error) if marked.is_ok() => {
                warn!("Deleting the Repair backup where it is: {error}");
            }
            Err(error) => {
                return Err(error)
                    .context("The Repair backup could be neither marked nor moved away");
            }
        }
    }
    if let Err(error) = clean_up(data_path) {
        warn!("Repair succeeded; what it replaced is deleted later: {error:#}");
    }
    Ok(())
}

/// Puts back what a Repair that did not finish had set aside, removing what
/// that Repair installed in its place. Returns whether there was anything to
/// put back. Safe to run again after being interrupted at any point. Refuses
/// while files of an earlier Repair that succeeded are still held.
pub(super) fn restore(data_path: &Path) -> anyhow::Result<bool> {
    clean_up(data_path)?;
    let backup = data_path.join(BACKUP);
    if !exists(&backup) {
        return Ok(false);
    }
    let complete = backup.join(COMPLETE);
    let failed = data_path.join(FAILED);
    if exists(&complete) {
        // What this Repair installed is moved out of the way first, so a
        // folder that refuses deletes still gets its old install back.
        std::fs::create_dir_all(&failed)?;
        for name in replaced_entries(data_path)? {
            let live = data_path.join(&name);
            if let Err(error) = std::fs::rename(&live, unused(&failed, &name)) {
                if !on_another_volume(&live, data_path, &error) {
                    return Err(error).with_context(|| {
                        format!("Failed to move what Repair installed at {name} out of the way")
                    });
                }
                remove_entry(&live)?;
            }
        }
        std::fs::remove_file(&complete)?;
    }
    for entry in std::fs::read_dir(&backup)? {
        let entry = entry?;
        let live = data_path.join(entry.file_name());
        if exists(&live) {
            // Only where the entry was never moved: the one in place is the
            // server's own.
            warn!("Repair backup holds a second {}", live.display());
            remove_entry(&entry.path())?;
        } else {
            std::fs::rename(entry.path(), &live)?;
        }
    }
    std::fs::remove_dir(&backup)?;
    if let Err(held) = clear(&failed) {
        warn!(
            "What the failed Repair installed is deleted later: {} is held",
            held.display()
        );
    }
    info!(
        "Put back what an unfinished Repair replaced in {}",
        data_path.display()
    );
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    fn write(path: std::path::PathBuf, bytes: &[u8]) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, bytes).unwrap();
    }

    /// Every file under `root` with its contents, links by their target.
    fn tree(root: &Path) -> BTreeMap<String, String> {
        fn walk(root: &Path, dir: &Path, out: &mut BTreeMap<String, String>) {
            for entry in std::fs::read_dir(dir).unwrap() {
                let path = entry.unwrap().path();
                let name = path
                    .strip_prefix(root)
                    .unwrap()
                    .to_string_lossy()
                    .replace('\\', "/");
                let meta = std::fs::symlink_metadata(&path).unwrap();
                if meta.file_type().is_symlink() {
                    out.insert(
                        name,
                        format!("-> {}", std::fs::read_link(&path).unwrap().display()),
                    );
                } else if meta.is_dir() {
                    out.insert(format!("{name}/"), String::new());
                    walk(root, &path, out);
                } else {
                    out.insert(
                        name,
                        String::from_utf8_lossy(&std::fs::read(&path).unwrap()).into(),
                    );
                }
            }
        }
        let mut out = BTreeMap::new();
        walk(root, root, &mut out);
        out
    }

    fn server() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path();
        write(data.join("mods/pack.jar"), b"pack mod");
        write(data.join("mods/added-by-hand.jar"), b"own mod");
        write(data.join("libraries/net/loader/loader.jar"), b"loader");
        write(data.join("defaultconfigs/a.toml"), b"defaults");
        write(data.join("launch_config.json"), b"{}");
        write(data.join("server.jar"), b"vanilla");
        write(data.join("forge-1.20.1-47.2.0-shim.JAR"), b"shim");
        write(data.join("world/level.dat"), b"save");
        write(data.join("config/own.toml"), b"config");
        write(data.join("server.properties"), b"level-name=world\n");
        write(data.join("notes.jar.txt"), b"not a jar");
        dir
    }

    /// What a Repair writes before it fails or succeeds.
    fn install_new(data: &Path) {
        write(data.join("mods/new.jar"), b"new mod");
        write(data.join("libraries/new/new.jar"), b"new loader");
        write(data.join("server.jar"), b"new vanilla");
        write(data.join("neoforge-installer.jar"), b"installer");
        write(data.join("launch_config.json"), b"{\"new\":true}");
    }

    const KEPT: [&str; 4] = [
        "world/level.dat",
        "config/own.toml",
        "server.properties",
        "notes.jar.txt",
    ];

    #[test]
    fn sets_aside_exactly_what_repair_replaces() {
        let dir = server();
        set_aside(dir.path()).unwrap();
        let mut left: Vec<_> = std::fs::read_dir(dir.path())
            .unwrap()
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .collect();
        left.sort();
        assert_eq!(
            left,
            [
                BACKUP,
                "config",
                "notes.jar.txt",
                "server.properties",
                "world"
            ]
        );
    }

    #[test]
    fn a_failed_repair_leaves_the_server_as_it_was() {
        let dir = server();
        let before = tree(dir.path());
        set_aside(dir.path()).unwrap();
        install_new(dir.path());
        assert!(restore(dir.path()).unwrap());
        assert_eq!(tree(dir.path()), before);
        assert!(!restore(dir.path()).unwrap(), "nothing is left to put back");
    }

    #[test]
    fn a_repair_that_fails_before_writing_anything_is_undone_too() {
        let dir = server();
        let before = tree(dir.path());
        set_aside(dir.path()).unwrap();
        assert!(restore(dir.path()).unwrap());
        assert_eq!(tree(dir.path()), before);
    }

    #[test]
    fn a_successful_repair_keeps_the_new_install_and_drops_the_old() {
        let dir = server();
        set_aside(dir.path()).unwrap();
        install_new(dir.path());
        let installed = tree(dir.path());
        discard(dir.path()).unwrap();
        let after = tree(dir.path());
        assert!(
            after.keys().all(|name| !name.starts_with(".gdl-repair")),
            "{after:?}"
        );
        assert!(!after.contains_key("mods/added-by-hand.jar"));
        assert_eq!(after["mods/new.jar"], "new mod");
        for (name, content) in &after {
            assert_eq!(&installed[name], content, "{name}");
        }
        assert!(!restore(dir.path()).unwrap());
        assert_eq!(tree(dir.path()), after);
    }

    #[test]
    fn a_launcher_closed_while_setting_aside_loses_nothing() {
        let dir = server();
        let before = tree(dir.path());
        // Two entries moved, the rest still in place, no completion mark.
        let backup = dir.path().join(BACKUP);
        std::fs::create_dir(&backup).unwrap();
        for name in ["mods", "server.jar"] {
            std::fs::rename(dir.path().join(name), backup.join(name)).unwrap();
        }
        assert!(restore(dir.path()).unwrap());
        assert_eq!(tree(dir.path()), before);
    }

    #[test]
    fn a_launcher_closed_while_putting_back_loses_nothing() {
        let dir = server();
        let before = tree(dir.path());
        set_aside(dir.path()).unwrap();
        install_new(dir.path());
        // The new install is cleared and one entry is already back.
        let backup = dir.path().join(BACKUP);
        for name in replaced_entries(dir.path()).unwrap() {
            remove_entry(&dir.path().join(name)).unwrap();
        }
        std::fs::remove_file(backup.join(COMPLETE)).unwrap();
        std::fs::rename(backup.join("mods"), dir.path().join("mods")).unwrap();
        assert!(restore(dir.path()).unwrap());
        assert_eq!(tree(dir.path()), before);
    }

    #[test]
    fn a_launcher_closed_while_dropping_the_old_install_keeps_the_new_one() {
        let dir = server();
        set_aside(dir.path()).unwrap();
        install_new(dir.path());
        // Renamed for deletion and half deleted.
        let discarded = dir.path().join(DISCARDED);
        std::fs::rename(dir.path().join(BACKUP), &discarded).unwrap();
        std::fs::remove_dir_all(discarded.join("mods")).unwrap();
        assert!(!restore(dir.path()).unwrap());
        let after = tree(dir.path());
        assert_eq!(after["mods/new.jar"], "new mod");
        assert_eq!(after["server.jar"], "new vanilla");
        assert!(
            after.keys().all(|name| !name.starts_with(".gdl-repair")),
            "{after:?}"
        );
    }

    #[test]
    fn nothing_else_in_the_server_is_touched_at_any_point() {
        let dir = server();
        let kept = |data: &Path| KEPT.map(|name| std::fs::read(data.join(name)).unwrap());
        let before = kept(dir.path());
        set_aside(dir.path()).unwrap();
        assert_eq!(kept(dir.path()), before);
        install_new(dir.path());
        restore(dir.path()).unwrap();
        assert_eq!(kept(dir.path()), before);
        set_aside(dir.path()).unwrap();
        discard(dir.path()).unwrap();
        assert_eq!(kept(dir.path()), before);
    }

    #[cfg(unix)]
    #[test]
    fn a_linked_mods_folder_comes_back_as_the_same_link_and_its_target_is_never_emptied() {
        let outside = tempfile::tempdir().unwrap();
        write(outside.path().join("shared/shared.jar"), b"shared");
        let dir = server();
        std::fs::remove_dir_all(dir.path().join("mods")).unwrap();
        std::os::unix::fs::symlink(outside.path().join("shared"), dir.path().join("mods")).unwrap();
        let before = tree(dir.path());

        // Failure: the link is back.
        set_aside(dir.path()).unwrap();
        assert!(!exists(&dir.path().join("mods")));
        install_new(dir.path());
        restore(dir.path()).unwrap();
        assert_eq!(tree(dir.path()), before);

        // Success: the link is gone, what it pointed to is kept.
        set_aside(dir.path()).unwrap();
        install_new(dir.path());
        discard(dir.path()).unwrap();
        assert_eq!(
            std::fs::read(outside.path().join("shared/shared.jar")).unwrap(),
            b"shared"
        );
        assert!(
            !std::fs::symlink_metadata(dir.path().join("mods"))
                .unwrap()
                .file_type()
                .is_symlink()
        );
    }

    /// The tree without the Repair's own folders.
    fn without_backup(tree: BTreeMap<String, String>) -> BTreeMap<String, String> {
        tree.into_iter()
            .filter(|(name, _)| !name.starts_with(".gdl-repair"))
            .collect()
    }

    #[cfg(unix)]
    fn set_mode(path: &Path, mode: u32) {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).unwrap();
    }

    /// Whether a folder made read-only still takes a new file, as it does for
    /// root: then a refusal cannot be made this way.
    #[cfg(unix)]
    fn still_writable(dir: &Path) -> bool {
        let probe = dir.join(".probe");
        let writable = std::fs::write(&probe, b"").is_ok();
        let _ = std::fs::remove_file(&probe);
        writable
    }

    #[test]
    fn a_backup_marked_as_succeeded_is_cleaned_up_and_never_put_back() {
        let dir = server();
        set_aside(dir.path()).unwrap();
        install_new(dir.path());
        let installed = without_backup(tree(dir.path()));
        // The Repair succeeded and its cleanup was cut half way.
        let backup = dir.path().join(BACKUP);
        std::fs::write(dir.path().join(SUCCEEDED), b"").unwrap();
        std::fs::remove_dir_all(backup.join("mods")).unwrap();
        assert!(!restore(dir.path()).unwrap());
        assert_eq!(tree(dir.path()), installed);
    }

    /// Windows refuses to rename a folder while a file inside it is open, and
    /// to delete that file: a folder in the way of the rename and one folder
    /// of the backup made read-only give the same two refusals.
    #[cfg(unix)]
    #[test]
    fn a_successful_repair_whose_backup_cannot_be_renamed_or_emptied_keeps_the_new_install() {
        let dir = server();
        set_aside(dir.path()).unwrap();
        install_new(dir.path());
        let installed = without_backup(tree(dir.path()));
        let held = dir.path().join(BACKUP).join("mods");
        let in_the_way = dir.path().join(DISCARDED).join("held");
        write(in_the_way.join("old.jar"), b"old");
        set_mode(&in_the_way, 0o555);
        set_mode(&held, 0o555);
        if still_writable(&held) {
            set_mode(&held, 0o755);
            set_mode(&in_the_way, 0o755);
            return;
        }
        discard(dir.path()).unwrap();
        set_mode(&in_the_way, 0o755);
        assert_eq!(without_backup(tree(dir.path())), installed);

        // The next Repair is refused, naming what is still held; the new
        // install stays.
        let refused = restore(dir.path()).unwrap_err();
        let refused = format!("{refused:#}");
        assert!(
            refused.contains("from the last Repair") && refused.contains(".jar"),
            "{refused}"
        );
        assert_eq!(without_backup(tree(dir.path())), installed);

        // Once it is let go, the next start cleans up and keeps the install.
        set_mode(&held, 0o755);
        assert!(!restore(dir.path()).unwrap());
        assert_eq!(tree(dir.path()), installed);
    }

    #[cfg(windows)]
    #[test]
    fn a_file_held_open_in_the_backup_keeps_the_new_install_and_is_cleaned_up_later() {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_SHARE_READ: u32 = 1;
        let dir = server();
        set_aside(dir.path()).unwrap();
        install_new(dir.path());
        let installed = without_backup(tree(dir.path()));
        let held = std::fs::OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ)
            .open(dir.path().join(BACKUP).join("mods").join("pack.jar"))
            .unwrap();
        discard(dir.path()).unwrap();
        let refused = format!("{:#}", restore(dir.path()).unwrap_err());
        assert!(refused.contains("pack.jar"), "{refused}");
        assert_eq!(without_backup(tree(dir.path())), installed);
        drop(held);
        assert!(!restore(dir.path()).unwrap());
        assert_eq!(tree(dir.path()), installed);
    }

    /// A folder without write permission cannot be moved to another folder
    /// on Linux, as a folder with a "deny delete" rule cannot on macOS.
    #[cfg(target_os = "linux")]
    #[test]
    fn an_entry_that_cannot_be_moved_stops_the_repair_before_anything_is_deleted() {
        let dir = server();
        let before = tree(dir.path());
        let libraries = dir.path().join("libraries");
        set_mode(&libraries, 0o555);
        if still_writable(&libraries) {
            set_mode(&libraries, 0o755);
            return;
        }
        // As the Repair does: a backup that could not be made is put back.
        let set = set_aside(dir.path());
        let restored = restore(dir.path());
        set_mode(&libraries, 0o755);
        assert!(set.is_err());
        restored.unwrap();
        assert_eq!(tree(dir.path()), before);
    }

    /// A backup folder locked as a whole (Finder's Locked, an ACL) can be
    /// neither renamed nor written into. A folder that is in the way of the
    /// rename and one the launcher cannot write into give the same refusals.
    #[cfg(unix)]
    #[test]
    fn a_successful_repair_whose_backup_folder_is_locked_keeps_the_new_install() {
        let dir = server();
        set_aside(dir.path()).unwrap();
        install_new(dir.path());
        let installed = without_backup(tree(dir.path()));
        let backup = dir.path().join(BACKUP);
        let in_the_way = dir.path().join(DISCARDED).join("held");
        write(in_the_way.join("old.jar"), b"old");
        set_mode(&in_the_way, 0o555);
        set_mode(&backup, 0o555);
        if still_writable(&backup) {
            set_mode(&backup, 0o755);
            set_mode(&in_the_way, 0o755);
            return;
        }
        discard(dir.path()).unwrap();
        // Starts while it stays locked keep the new install.
        assert!(restore(dir.path()).is_err());
        assert_eq!(without_backup(tree(dir.path())), installed);
        // Unlocked, the next start cleans up and still keeps it.
        set_mode(&backup, 0o755);
        set_mode(&in_the_way, 0o755);
        assert!(!restore(dir.path()).unwrap());
        assert_eq!(tree(dir.path()), installed);
    }

    /// A folder that refuses deletes (an inherited "deny delete" ACL) still
    /// lets entries move: what a failed Repair installed is moved out of the
    /// way, so the old install comes back whole.
    #[cfg(unix)]
    #[test]
    fn a_failed_repair_whose_new_files_cannot_be_deleted_still_gets_the_old_install_back() {
        let dir = server();
        let before = tree(dir.path());
        set_aside(dir.path()).unwrap();
        install_new(dir.path());
        let stuck = dir.path().join("mods/stuck");
        write(stuck.join("partial.jar"), b"partial");
        set_mode(&stuck, 0o555);
        if still_writable(&stuck) {
            set_mode(&stuck, 0o755);
            return;
        }
        let restored = restore(dir.path());
        assert_eq!(without_backup(tree(dir.path())), before);
        assert!(restored.unwrap());
        // What could not be deleted goes at a later start.
        let leftover = std::fs::read_dir(dir.path())
            .unwrap()
            .flatten()
            .find_map(|entry| {
                let found = entry.path().join("mods/stuck");
                exists(&found).then_some(found)
            })
            .unwrap();
        set_mode(&leftover, 0o755);
        assert!(!restore(dir.path()).unwrap());
        assert_eq!(tree(dir.path()), before);
    }

    /// What a failed Repair installed and the launcher cannot delete (an
    /// inherited "deny delete" ACL on macOS) stays behind, and later Repairs
    /// go ahead as if it were not there.
    #[cfg(unix)]
    #[test]
    fn what_a_failed_repair_could_not_delete_does_not_stop_later_repairs() {
        let dir = server();
        let before = tree(dir.path());
        set_aside(dir.path()).unwrap();
        install_new(dir.path());
        let stuck = dir.path().join("mods/stuck");
        write(stuck.join("partial.jar"), b"partial");
        set_mode(&stuck, 0o555);
        if still_writable(&stuck) {
            set_mode(&stuck, 0o755);
            return;
        }
        assert!(restore(dir.path()).unwrap());
        let leftover = dir.path().join(FAILED).join("mods/stuck");
        assert!(exists(&leftover));

        // A start, then a Repair that fails again: the old install is back.
        let next_start = restore(dir.path());
        let failed_again = set_aside(dir.path()).and_then(|()| {
            install_new(dir.path());
            restore(dir.path())
        });
        let after_failure = without_backup(tree(dir.path()));
        // And one that succeeds keeps its new install.
        let succeeded = set_aside(dir.path()).and_then(|()| {
            install_new(dir.path());
            let installed = without_backup(tree(dir.path()));
            discard(dir.path())?;
            Ok(installed)
        });
        let after_success = without_backup(tree(dir.path()));
        set_mode(&leftover, 0o755);
        assert!(!next_start.unwrap());
        assert!(failed_again.unwrap());
        assert_eq!(after_failure, before);
        assert_eq!(succeeded.unwrap(), after_success);

        // Once it can be deleted, the next start removes it.
        assert!(!restore(dir.path()).unwrap());
        assert_eq!(tree(dir.path()), after_success);
        assert_ne!(after_success, before);
    }

    #[test]
    fn a_server_with_none_of_the_replaced_entries_repairs_and_restores() {
        let dir = tempfile::tempdir().unwrap();
        write(dir.path().join("server.properties"), b"x");
        set_aside(dir.path()).unwrap();
        install_new(dir.path());
        assert!(restore(dir.path()).unwrap());
        assert_eq!(
            tree(dir.path()),
            BTreeMap::from([("server.properties".to_string(), "x".to_string())])
        );
    }
}
