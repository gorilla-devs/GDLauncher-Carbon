//! A managed Java's folder is moved aside before it is deleted or unpacked
//! again. On Windows a file in use cannot be deleted, so deleting in place
//! stopped halfway and left a Java that no longer ran but stayed listed.
//! A folder holding a file in use cannot be renamed either, so the move
//! takes the whole Java or nothing.

use anyhow::Context;
use std::path::{Path, PathBuf};

/// The name a set-aside folder starts with, in the managed Javas folder.
/// Such a folder is never a Java to list, and goes at the next start.
pub(crate) const PREFIX: &str = ".gdl-removing-";

pub(crate) const IN_USE: &str = "This Java is in use by another program. Close it, then try again.";

/// A Java folder moved aside: put back, or deleted.
#[derive(Debug)]
pub(crate) struct SetAside {
    folder: PathBuf,
    aside: PathBuf,
}

/// Moves `folder` aside beside it. `None` when there is no folder.
pub(crate) fn set_aside(folder: &Path) -> anyhow::Result<Option<SetAside>> {
    match std::fs::symlink_metadata(folder) {
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    }
    let aside = folder
        .parent()
        .context("a Java folder has no parent")?
        .join(format!("{PREFIX}{}", uuid::Uuid::new_v4().simple()));
    match rename(folder, &aside) {
        Ok(()) => Ok(Some(SetAside {
            folder: folder.to_owned(),
            aside,
        })),
        Err(error) if in_use(&error) => Err(anyhow::Error::new(error).context(IN_USE)),
        Err(error) => {
            Err(anyhow::Error::new(error)
                .context(format!("Could not move {} aside", folder.display())))
        }
    }
}

/// Deletes the Java folder `folder` whole, or refuses with [`IN_USE`] and
/// touches nothing.
pub(crate) fn remove_java_folder(folder: &Path) -> anyhow::Result<()> {
    if let Some(aside) = set_aside(folder)? {
        aside.discard();
    }
    Ok(())
}

impl SetAside {
    /// Deletes it. What cannot be deleted now goes at the next start.
    pub(crate) fn discard(self) {
        if let Err(error) = std::fs::remove_dir_all(&self.aside) {
            tracing::warn!(
                "Could not delete the Java set aside at {}: {error}; it goes at the next start",
                self.aside.display()
            );
        }
    }

    fn put_back(self) {
        if let Err(error) = std::fs::rename(&self.aside, &self.folder) {
            tracing::warn!(
                "Could not put the Java at {} back from {}: {error}",
                self.folder.display(),
                self.aside.display()
            );
        }
    }
}

/// After a Java was unpacked again into `folder`: the one set aside before
/// goes when the new one is `kept`; otherwise what the unpack left goes and
/// the earlier one comes back.
pub(crate) fn settle(previous: Option<SetAside>, folder: &Path, kept: bool) {
    let Some(previous) = previous else {
        return;
    };
    if kept {
        previous.discard();
        return;
    }
    match std::fs::remove_dir_all(folder) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => tracing::warn!(
            "Could not delete the failed Java unpacked at {}: {error}",
            folder.display()
        ),
    }
    previous.put_back();
}

/// Deletes what an earlier session set aside in the managed Javas folder
/// `root` and could not delete.
pub(crate) fn sweep(root: &Path) {
    let Ok(entries) = std::fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        if !entry.file_name().to_string_lossy().starts_with(PREFIX) {
            continue;
        }
        if let Err(error) = std::fs::remove_dir_all(entry.path()) {
            tracing::warn!(
                "Could not delete the Java set aside at {}: {error}",
                entry.path().display()
            );
        }
    }
}

/// Whether a refused move means a program holds a file in the folder.
/// Windows answers access denied, or a sharing violation.
fn in_use(error: &std::io::Error) -> bool {
    error.kind() == std::io::ErrorKind::PermissionDenied
        || cfg!(windows) && matches!(error.raw_os_error(), Some(32 | 33))
}

fn rename(from: &Path, to: &Path) -> std::io::Result<()> {
    #[cfg(test)]
    if refusals::take(from) {
        // What Windows answers for a folder holding a file in use.
        return Err(std::io::Error::from(std::io::ErrorKind::PermissionDenied));
    }
    std::fs::rename(from, to)
}

/// Moves refused as Windows refuses a folder holding a file in use, which
/// the other systems never do.
#[cfg(test)]
pub(crate) mod refusals {
    use std::collections::HashSet;
    use std::path::{Path, PathBuf};
    use std::sync::Mutex;

    static REFUSED: Mutex<Option<HashSet<PathBuf>>> = Mutex::new(None);

    pub(crate) fn refuse(folder: &Path) {
        REFUSED
            .lock()
            .unwrap()
            .get_or_insert_default()
            .insert(folder.to_owned());
    }

    pub(super) fn take(folder: &Path) -> bool {
        REFUSED
            .lock()
            .unwrap()
            .as_mut()
            .is_some_and(|refused| refused.remove(folder))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn java(root: &Path, name: &str, bytes: &[u8]) -> PathBuf {
        let folder = root.join(name);
        std::fs::create_dir_all(folder.join("bin")).unwrap();
        std::fs::write(folder.join("bin").join("java"), bytes).unwrap();
        std::fs::write(folder.join("release"), bytes).unwrap();
        folder
    }

    fn names(root: &Path) -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(root)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        names
    }

    #[test]
    fn a_java_in_use_is_not_deleted_at_all() {
        let root = tempfile::tempdir().unwrap();
        let folder = java(root.path(), "zulu17", b"old");
        refusals::refuse(&folder);

        let error = remove_java_folder(&folder).unwrap_err();

        assert_eq!(error.to_string(), IN_USE);
        assert_eq!(
            std::fs::read(folder.join("bin").join("java")).unwrap(),
            b"old"
        );
        assert_eq!(std::fs::read(folder.join("release")).unwrap(), b"old");
        assert_eq!(names(root.path()), ["zulu17"]);
    }

    #[test]
    fn a_java_is_deleted_whole_and_nothing_is_left_aside() {
        let root = tempfile::tempdir().unwrap();
        let folder = java(root.path(), "zulu17", b"old");

        remove_java_folder(&folder).unwrap();

        assert!(names(root.path()).is_empty());
        remove_java_folder(&folder).expect("a missing folder is already gone");
    }

    #[test]
    fn a_failed_unpack_puts_the_earlier_java_back() {
        let root = tempfile::tempdir().unwrap();
        let folder = java(root.path(), "zulu17", b"old");
        let previous = set_aside(&folder).unwrap();
        java(root.path(), "zulu17", b"new, failing its check");

        settle(previous, &folder, false);

        assert_eq!(
            std::fs::read(folder.join("bin").join("java")).unwrap(),
            b"old"
        );
        assert_eq!(names(root.path()), ["zulu17"]);
    }

    #[test]
    fn a_kept_unpack_drops_the_earlier_java() {
        let root = tempfile::tempdir().unwrap();
        let folder = java(root.path(), "zulu17", b"old");
        let previous = set_aside(&folder).unwrap();
        java(root.path(), "zulu17", b"new");

        settle(previous, &folder, true);

        assert_eq!(
            std::fs::read(folder.join("bin").join("java")).unwrap(),
            b"new"
        );
        assert_eq!(names(root.path()), ["zulu17"]);
    }

    #[test]
    fn the_start_deletes_only_what_was_set_aside() {
        let root = tempfile::tempdir().unwrap();
        java(root.path(), "zulu17", b"kept");
        java(root.path(), &format!("{PREFIX}left"), b"left");

        sweep(root.path());

        assert_eq!(names(root.path()), ["zulu17"]);
    }
}
