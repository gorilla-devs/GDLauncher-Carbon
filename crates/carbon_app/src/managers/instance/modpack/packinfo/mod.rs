use std::collections::HashMap;
use std::path::Path;

use anyhow::bail;
use serde::{Deserialize, Serialize};

mod scan;
mod v1;

pub use scan::scan_dir;

#[derive(Debug, Clone)]
pub struct PackInfo {
    pub files: HashMap<String, FileHashes>,
}

#[derive(Debug, Clone)]
pub struct FileHashes {
    pub sha512: [u8; 64],
    pub md5: [u8; 16],
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "_version")]
enum PackInfoWrapper {
    #[serde(rename = "1")]
    V1(v1::PackInfo),
}

/// An instance's record of the files its modpack installed (`packinfo.json`
/// in the instance folder).
#[derive(Debug)]
pub enum Installed {
    Recorded(PackInfo),
    /// No record: not a pack, an import, or a copy made by 2.0.40.
    Missing,
    /// A record that cannot be read as one: emptied or cut short by a sync or
    /// backup tool, a partial copy between PCs, a disk error or a hand edit.
    /// Repair writes a new one.
    Damaged(anyhow::Error),
}

impl Installed {
    pub async fn read(root: &Path) -> std::io::Result<Self> {
        match tokio::fs::read(root.join("packinfo.json")).await {
            Ok(bytes) => Ok(Self::from_bytes(&bytes)),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Self::Missing),
            Err(error) => Err(error),
        }
    }

    pub fn from_bytes(bytes: &[u8]) -> Self {
        let record = std::str::from_utf8(bytes)
            .map_err(anyhow::Error::from)
            .and_then(parse_packinfo);
        match record {
            Ok(record) => Self::Recorded(record),
            Err(error) => Self::Damaged(error),
        }
    }

    /// The record, where a damaged one is as good as none: for a reader that
    /// only saves work with it, and for Repair, which replaces it.
    pub fn usable(self) -> Option<PackInfo> {
        match self {
            Self::Recorded(record) => Some(record),
            Self::Missing => None,
            Self::Damaged(error) => {
                tracing::warn!(
                    ?error,
                    "the installed pack record is damaged and is not used"
                );
                None
            }
        }
    }

    /// The record, where a damaged one stops the change: an update goes by
    /// it to tell the pack's files from the player's.
    pub fn required(self) -> anyhow::Result<Option<PackInfo>> {
        match self {
            Self::Recorded(record) => Ok(Some(record)),
            Self::Missing => Ok(None),
            Self::Damaged(error) => Err(error.context(
                "GDLauncher's record of the files this modpack installed is damaged. Run Repair on this instance.",
            )),
        }
    }
}

pub fn parse_packinfo(packinfo_str: &str) -> anyhow::Result<PackInfo> {
    let packinfo = serde_json::from_str::<PackInfoWrapper>(packinfo_str)?;

    let packinfo = match packinfo {
        PackInfoWrapper::V1(packinfo) => packinfo.into(),
    };

    validate_packinfo(&packinfo)?;

    Ok(packinfo)
}

/// packinfo.json is written only by the launcher, so a key that fails this is
/// corruption: reject it before it reaches a `data_path.join(...)`.
fn validate_packinfo(packinfo: &PackInfo) -> anyhow::Result<()> {
    for key in packinfo.files.keys() {
        validate_packinfo_key(key)?;
    }
    Ok(())
}

/// A valid key starts with `/`, names a path and has no `//` (its tail would
/// be absolute, and `Path::join` lets an absolute path replace the base), no
/// `\` and no `..` segment.
fn validate_packinfo_key(key: &str) -> anyhow::Result<()> {
    // Display, not Debug: Debug escapes `\`, so the error would not show the key.
    if !key.starts_with('/') || key.len() <= 1 {
        bail!("packinfo key '{key}' must start with '/' and name a non-empty path");
    }
    if key.contains("//") {
        bail!("packinfo key '{key}' contains a doubled '/'");
    }
    if key.contains('\\') {
        bail!("packinfo key '{key}' contains a backslash");
    }
    if has_dotdot_segment(key) {
        bail!("packinfo key '{key}' contains a '..' path segment");
    }
    Ok(())
}

/// True if `path` has a `..` segment (not `..` inside a name such as
/// `foo..bar.jar`). `Path::starts_with` compares components without resolving
/// `..`, so the join sites in `disk_scan.rs` and `run/modpack.rs` run this too.
pub fn has_dotdot_segment(path: &str) -> bool {
    path.split('/').any(|segment| segment == "..")
}

pub fn make_packinfo(info: PackInfo) -> Result<String, serde_json::Error> {
    serde_json::to_string_pretty(&PackInfoWrapper::V1(info.into()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn packinfo_with_key(key: &str) -> PackInfo {
        let mut files = HashMap::new();
        files.insert(
            key.to_string(),
            FileHashes {
                sha512: [0u8; 64],
                md5: [0u8; 16],
            },
        );
        PackInfo { files }
    }

    /// Builds the JSON with the real serializer, as a corrupted `packinfo.json`
    /// would hold it.
    fn serialize(key: &str) -> String {
        make_packinfo(packinfo_with_key(key)).unwrap()
    }

    /// A record that a sync tool, a partial copy or a disk error cut short reads
    /// as damaged, not as an error.
    #[tokio::test]
    async fn a_record_that_cannot_be_read_as_one_is_damaged_and_none_is_missing() {
        let dir = tempfile::tempdir().unwrap();
        let record = dir.path().join("packinfo.json");
        assert!(matches!(
            Installed::read(dir.path()).await.unwrap(),
            Installed::Missing
        ));

        let good = serialize("/mods/a.jar");
        let outside = serialize("/mods/../evil.jar");
        for damaged in [
            &b""[..],
            &good.as_bytes()[..good.len() / 2],
            &[0xff, 0xfe, 0x00],
            b"null",
            outside.as_bytes(),
        ] {
            std::fs::write(&record, damaged).unwrap();
            assert!(
                matches!(
                    Installed::read(dir.path()).await.unwrap(),
                    Installed::Damaged(_)
                ),
                "{damaged:?}"
            );
        }

        std::fs::write(&record, &good).unwrap();
        let Installed::Recorded(read) = Installed::read(dir.path()).await.unwrap() else {
            panic!("a whole record is read");
        };
        assert!(read.files.contains_key("/mods/a.jar"));
    }

    #[test]
    fn a_damaged_record_is_no_record_to_repair_and_stops_an_update() {
        let good = serialize("/mods/a.jar");
        assert!(Installed::from_bytes(b"").usable().is_none());
        assert!(Installed::Missing.usable().is_none());
        assert!(Installed::from_bytes(good.as_bytes()).usable().is_some());

        let error = Installed::from_bytes(b"").required().unwrap_err();
        assert!(
            error.to_string().contains("Run Repair on this instance"),
            "{error:#}"
        );
        assert!(Installed::Missing.required().unwrap().is_none());
        assert!(
            Installed::from_bytes(good.as_bytes())
                .required()
                .unwrap()
                .is_some()
        );
    }

    #[test]
    fn parse_packinfo_rejects_empty_key() {
        let err = parse_packinfo(&serialize("")).unwrap_err();
        assert!(
            err.to_string().contains("''"),
            "error should name the offending key: {err}"
        );
    }

    #[test]
    fn parse_packinfo_rejects_double_slash_key() {
        let err = parse_packinfo(&serialize("//tmp/x")).unwrap_err();
        assert!(
            err.to_string().contains("//tmp/x"),
            "error should name the offending key: {err}"
        );
    }

    #[test]
    fn parse_packinfo_rejects_backslash_and_dotdot() {
        let err = parse_packinfo(&serialize("/mods/..\\evil.jar")).unwrap_err();
        assert!(
            err.to_string().contains("/mods/..\\evil.jar"),
            "error should name the offending key: {err}"
        );

        let err = parse_packinfo(&serialize("/mods/../evil.jar")).unwrap_err();
        assert!(
            err.to_string().contains("/mods/../evil.jar"),
            "error should name the offending key: {err}"
        );
    }

    #[test]
    fn parse_packinfo_accepts_a_well_formed_key() {
        let packinfo = parse_packinfo(&serialize("/mods/a.jar")).unwrap();
        assert!(packinfo.files.contains_key("/mods/a.jar"));
    }
}
