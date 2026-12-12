//! Plans a modpack version change (or Repair) of an instance's files.
//!
//! [`plan`] is pure: from the last staged record, the target version, the
//! staged files and the disk it returns one [`PlanEntry`] per path. A file the
//! player modified, disabled or deleted is kept as it is.

use std::collections::{BTreeSet, HashMap, HashSet};

use super::packinfo::{FileHashes, PackInfo};

/// True for `/saves` itself or any path under it, never for a sibling that
/// only shares the prefix (`/savesbackup/x`, `/saves.zip`). Every saves check
/// goes through this rather than a raw `starts_with("/saves")`.
pub(crate) fn is_saves_path(path: &str) -> bool {
    path == "/saves" || path.starts_with("/saves/")
}

/// Which kind of apply this plan is for. `VersionChange` moves the instance
/// to a new pack version; `Repair` restores the version already installed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ApplyMode {
    VersionChange,
    Repair { re_enable_disabled: bool },
}

/// What is actually present on disk for a given path, independent of what
/// the pack manifests say should be there.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DiskState {
    Present { md5: [u8; 16] },
    Missing,
    Disabled { md5: [u8; 16] },
}

/// What the planner decided to do with a path.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub enum PlanAction {
    Replace,
    Create,
    Delete,
    Keep,
    ReplaceDisabled,
    ReEnable,
}

/// Why the planner made the [`PlanAction`] it did, for audit trails and UI
/// explanations.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub enum PlanReason {
    PackUpdate,
    Unchanged,
    ModifiedByUser {
        original: [u8; 16],
        current: [u8; 16],
    },
    DeletedByUser,
    DisabledByUser,
    InSaveFolder,
    PackDropped,
    DroppedButModified {
        original: [u8; 16],
        current: [u8; 16],
    },
    PreservedExisting,
    RepairOverwrote {
        original: [u8; 16],
        current: [u8; 16],
    },
    RepairRestored,
    ReEnabled,
    /// The Delete for this path was skipped: on a case-insensitive filesystem it
    /// is the same file as `surviving_path`, which `target` still ships.
    CaseAliasedByTarget {
        surviving_path: String,
    },
    /// A version change resumed after an older apply consumed its staged source
    /// while writing a disabled target: the old bare file and a matching twin let
    /// it finish the Delete. Newer applies keep their sources and resume from
    /// their own record before this planner runs.
    DisabledReplaceResumed,
}

/// One path's worth of decision.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct PlanEntry {
    pub path: String,
    pub action: PlanAction,
    pub reason: PlanReason,
}

/// Everything [`plan`] needs to decide every path.
#[derive(Debug)]
pub struct PlanInputs<'a> {
    /// The pack info last staged onto this instance. `None` means a fresh
    /// install.
    pub old: Option<&'a PackInfo>,
    /// The pack info for the version being applied.
    pub target: &'a PackInfo,
    /// Paths whose target-version bytes are already staged and ready to be
    /// moved into place.
    pub staged: &'a HashSet<String>,
    /// What's actually on disk right now, keyed by path.
    pub disk: &'a HashMap<String, DiskState>,
    /// For a path `Present` on disk, the md5 of a `.disabled` twin next to it
    /// (see [`super::disk_scan::DiskScan`]). Only the version change arm that
    /// finishes an interrupted disabled Replace reads it; empty is always safe.
    pub coexisting_disabled_twin_md5: &'a HashMap<String, [u8; 16]>,
    pub mode: ApplyMode,
    /// Whether the instance's filesystem folds case (Windows and macOS by
    /// default, not ext4). Used to match case variants between `old` and
    /// `target`, to protect case variants of saves, and to skip a Delete of a
    /// path that is the same file as a surviving `target` path.
    pub fs_case_insensitive: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum PlanError {
    #[error(
        "planner requires a staged source for {path} but none exists — refusing to continue rather than silently skipping"
    )]
    MissingStagedSource { path: String },
    #[error("ambiguous case-equivalent pack ownership for {path}")]
    AmbiguousCaseOwnership { path: String },
}

/// Decides what to do with every path in `old ∪ target`. `/saves` paths are
/// decided first: on disk or recorded in `old`, `Keep` (a deleted world never
/// comes back, not even through Repair); otherwise the normal rows apply.
pub fn plan(inputs: PlanInputs) -> Result<Vec<PlanEntry>, PlanError> {
    plan_remaining(inputs, &HashSet::new())
}

/// [`plan`] without the paths in `resumed`, which have a recorded change of
/// their own. The full `old` and `target` maps still decide case variants
/// for the rest; dropping target paths would turn variants into drops.
pub(crate) fn plan_remaining(
    inputs: PlanInputs,
    resumed: &HashSet<String>,
) -> Result<Vec<PlanEntry>, PlanError> {
    let PlanInputs {
        old,
        target,
        staged,
        disk,
        coexisting_disabled_twin_md5,
        mode,
        fs_case_insensitive,
    } = inputs;

    let mut universe: BTreeSet<String> = BTreeSet::new();
    if let Some(old) = old {
        universe.extend(old.files.keys().cloned());
    }
    universe.extend(target.files.keys().cloned());

    let equivalent_owners =
        |pack: Option<&PackInfo>| -> Result<HashMap<String, String>, PlanError> {
            let mut folded = HashMap::new();
            if fs_case_insensitive {
                for key in pack.into_iter().flat_map(|p| p.files.keys()) {
                    if folded
                        .insert(key.to_ascii_lowercase(), key.clone())
                        .is_some()
                    {
                        return Err(PlanError::AmbiguousCaseOwnership {
                            path: key.to_ascii_lowercase(),
                        });
                    }
                }
            }
            Ok(folded)
        };
    let target_folded = equivalent_owners(Some(target))?;
    let old_folded = equivalent_owners(old)?;

    let mut entries = Vec::with_capacity(universe.len());

    for path in universe.iter().filter(|path| !resumed.contains(*path)) {
        let disk_state = disk
            .get(path)
            .or_else(|| {
                old_folded
                    .get(&path.to_ascii_lowercase())
                    .and_then(|p| disk.get(p))
            })
            .copied()
            .unwrap_or(DiskState::Missing);
        let old_hashes = old.and_then(|o| {
            o.files.get(path).or_else(|| {
                old_folded
                    .get(&path.to_ascii_lowercase())
                    .and_then(|key| o.files.get(key))
            })
        });
        let target_hashes = target.files.get(path);

        // Bytes in saves are always kept. A missing save is kept only when `old`
        // knew it, so a world the pack stages can still be created.
        if is_saves_path(path) || (fs_case_insensitive && is_saves_path(&path.to_ascii_lowercase()))
        {
            let protect_missing_save = old_hashes.is_some();
            let protected = match disk_state {
                DiskState::Present { .. } | DiskState::Disabled { .. } => true,
                DiskState::Missing => protect_missing_save,
            };
            if protected {
                entries.push(PlanEntry {
                    path: path.clone(),
                    action: PlanAction::Keep,
                    reason: PlanReason::InSaveFolder,
                });
                continue;
            }
        }

        let (mut action, mut reason) = match &mode {
            ApplyMode::VersionChange => decide_version_change(
                old_hashes,
                target_hashes,
                disk_state,
                staged,
                path,
                coexisting_disabled_twin_md5.get(path).copied(),
            )?,
            ApplyMode::Repair { re_enable_disabled } => decide_repair(
                old_hashes,
                target_hashes,
                disk_state,
                staged,
                path,
                *re_enable_disabled,
            )?,
        };

        // Delete has two sources: `decide_dropped` (target has no such path) and
        // the interrupted disabled Replace finisher (target has this exact path,
        // and the Delete clears a stale bare copy). Only the first can hit a case
        // variant of a surviving target path, the same file on a case-insensitive
        // disk. Requiring that target lacks the exact path keeps the second Delete.
        if fs_case_insensitive && action == PlanAction::Delete && target.files.get(path).is_none() {
            if let Some(surviving) = target_folded.get(&path.to_ascii_lowercase()) {
                action = PlanAction::Keep;
                reason = PlanReason::CaseAliasedByTarget {
                    surviving_path: surviving.to_string(),
                };
            }
        }

        entries.push(PlanEntry {
            path: path.clone(),
            action,
            reason,
        });
    }

    Ok(entries)
}

/// Decision procedure for [`ApplyMode::VersionChange`]: reconcile the
/// instance against a new pack version. Grouped by which of `old`/`target`
/// the path belongs to.
fn decide_version_change(
    old_hashes: Option<&FileHashes>,
    target_hashes: Option<&FileHashes>,
    disk_state: DiskState,
    staged: &HashSet<String>,
    path: &str,
    coexisting_disabled_twin_md5: Option<[u8; 16]>,
) -> Result<(PlanAction, PlanReason), PlanError> {
    Ok(match (old_hashes, target_hashes) {
        // In both the last staged version and the target.
        (Some(old_hashes), Some(target_hashes)) => match disk_state {
            // Disk already matches the target but not `old`: a version change cut off
            // after writing the new bytes and before saving the record. Checked before
            // the modified-by-user arm, so a resumed apply is not reported as an edit.
            DiskState::Present { md5 } if md5 == target_hashes.md5 && md5 != old_hashes.md5 => {
                (PlanAction::Keep, PlanReason::Unchanged)
            }
            DiskState::Present { md5 } if md5 != old_hashes.md5 => (
                PlanAction::Keep,
                PlanReason::ModifiedByUser {
                    original: old_hashes.md5,
                    current: md5,
                },
            ),
            // Pristine and the target ships the same bytes: nothing to do, even if
            // the path is staged.
            DiskState::Present { .. } if old_hashes.md5 == target_hashes.md5 => {
                (PlanAction::Keep, PlanReason::Unchanged)
            }
            // Pristine, the target differs and the new bytes are staged.
            DiskState::Present { .. } if staged.contains(path) => {
                (PlanAction::Replace, PlanReason::PackUpdate)
            }
            // Pristine, the target differs and nothing is staged. A disabled Replace
            // cut off after writing the `.disabled` twin leaves the stale bare file:
            // when the twin matches the target, Delete removes it. Otherwise it fails.
            DiskState::Present { .. } => match coexisting_disabled_twin_md5 {
                Some(twin_md5) if twin_md5 == target_hashes.md5 => {
                    (PlanAction::Delete, PlanReason::DisabledReplaceResumed)
                }
                _ => {
                    return Err(PlanError::MissingStagedSource {
                        path: path.to_string(),
                    });
                }
            },
            DiskState::Missing => (PlanAction::Keep, PlanReason::DeletedByUser),
            DiskState::Disabled { .. } => (PlanAction::Keep, PlanReason::DisabledByUser),
        },
        // In the last staged version, dropped by the target.
        (Some(old_hashes), None) => decide_dropped(old_hashes, disk_state),
        // New in the target (or a fresh install).
        (None, Some(_)) => match disk_state {
            DiskState::Missing => {
                if staged.contains(path) {
                    (PlanAction::Create, PlanReason::PackUpdate)
                } else {
                    // No staged source to create the file from.
                    return Err(PlanError::MissingStagedSource {
                        path: path.to_string(),
                    });
                }
            }
            // No record of this file, so it may be the player's: never overwrite it.
            DiskState::Present { .. } => (PlanAction::Keep, PlanReason::PreservedExisting),
            // Creating the enabled path would leave both an enabled and a disabled
            // copy.
            DiskState::Disabled { .. } => (PlanAction::Keep, PlanReason::PreservedExisting),
        },
        (None, None) => unreachable!("path is drawn from old ∪ target"),
    })
}

/// For a path `old` had and `target` dropped, in both modes. Repair can meet
/// one when an interrupted apply left the record on an older version.
fn decide_dropped(old_hashes: &FileHashes, disk_state: DiskState) -> (PlanAction, PlanReason) {
    match disk_state {
        DiskState::Present { md5 } if md5 == old_hashes.md5 => {
            (PlanAction::Delete, PlanReason::PackDropped)
        }
        DiskState::Present { md5 } => (
            PlanAction::Keep,
            PlanReason::DroppedButModified {
                original: old_hashes.md5,
                current: md5,
            },
        ),
        DiskState::Missing => (PlanAction::Keep, PlanReason::DeletedByUser),
        // The stale disabled twin (`foo.jar.disabled` when the pack drops
        // `foo.jar`) is listed as untracked. `same_mod` removes it when the update
        // ships that mod's next file.
        DiskState::Disabled { .. } => (PlanAction::Keep, PlanReason::DisabledByUser),
    }
}

/// Decision procedure for [`ApplyMode::Repair`], against the installed
/// version (`target`). A path in `target` is decided by `target`'s hash
/// alone. Only paths in `old` but not `target` (left by an interrupted apply)
/// go through [`decide_dropped`], as in a version change.
fn decide_repair(
    old_hashes: Option<&FileHashes>,
    target_hashes: Option<&FileHashes>,
    disk_state: DiskState,
    staged: &HashSet<String>,
    path: &str,
    re_enable_disabled: bool,
) -> Result<(PlanAction, PlanReason), PlanError> {
    let Some(target_hashes) = target_hashes else {
        let old_hashes = old_hashes.expect(
            "path is drawn from old ∪ target; a path absent from target must be present in old",
        );
        return Ok(decide_dropped(old_hashes, disk_state));
    };
    let target_md5 = target_hashes.md5;

    Ok(match disk_state {
        DiskState::Present { md5 } if md5 == target_md5 => {
            (PlanAction::Keep, PlanReason::Unchanged)
        }
        // Damaged bytes with the right ones staged: Repair overwrites them.
        DiskState::Present { md5 } if staged.contains(path) => (
            PlanAction::Replace,
            PlanReason::RepairOverwrote {
                original: target_md5,
                current: md5,
            },
        ),
        DiskState::Present { .. } => {
            return Err(PlanError::MissingStagedSource {
                path: path.to_string(),
            });
        }
        DiskState::Missing if staged.contains(path) => {
            (PlanAction::Create, PlanReason::RepairRestored)
        }
        DiskState::Missing => {
            return Err(PlanError::MissingStagedSource {
                path: path.to_string(),
            });
        }
        // `re_enable_disabled` decides the Disabled case alone: set, every
        // disabled file comes back (staged only if its bytes need repair); unset,
        // the file stays disabled and is repaired in place if damaged.
        DiskState::Disabled { md5 } if re_enable_disabled => {
            if md5 != target_md5 && !staged.contains(path) {
                return Err(PlanError::MissingStagedSource {
                    path: path.to_string(),
                });
            }
            (PlanAction::ReEnable, PlanReason::ReEnabled)
        }
        DiskState::Disabled { md5 } if md5 == target_md5 => {
            (PlanAction::Keep, PlanReason::DisabledByUser)
        }
        DiskState::Disabled { md5 } if staged.contains(path) => (
            PlanAction::ReplaceDisabled,
            PlanReason::RepairOverwrote {
                original: target_md5,
                current: md5,
            },
        ),
        DiskState::Disabled { .. } => {
            return Err(PlanError::MissingStagedSource {
                path: path.to_string(),
            });
        }
    })
}

#[cfg(test)]
mod test {
    use std::collections::{HashMap, HashSet};

    use super::*;
    use crate::managers::instance::modpack::packinfo::{FileHashes, PackInfo};

    const PATH: &str = "/mods/a.jar";
    // For the "saves folder, disk missing" tests below; two tests shadow it
    // with a local `SAVE_PATH`.
    const SAVE_PATH: &str = "/saves/w/level.dat";

    fn hashes(seed: u8) -> FileHashes {
        FileHashes {
            sha512: [seed; 64],
            md5: [seed; 16],
        }
    }

    fn packinfo(entries: &[(&str, u8)]) -> PackInfo {
        PackInfo {
            files: entries
                .iter()
                .map(|(p, s)| (p.to_string(), hashes(*s)))
                .collect(),
        }
    }

    struct Case {
        name: &'static str,
        old: Option<&'static [(&'static str, u8)]>,
        target: &'static [(&'static str, u8)],
        staged: &'static [&'static str],
        disk: &'static [(&'static str, DiskCase)],
        mode: ApplyMode,
        expect: Expect,
    }

    #[derive(Clone, Copy)]
    enum DiskCase {
        Present(u8),
        Missing,
        Disabled(u8),
    }

    enum Expect {
        Entry(PlanAction, PlanReason),
        Error,
    }

    // Every table case checks the one path `PATH` (saves cases call
    // `run_for_path` directly).
    fn run(case: Case) {
        run_for_path(case, PATH);
    }

    fn run_for_path(case: Case, path: &str) {
        let old = case.old.map(packinfo);
        let target = packinfo(case.target);
        let staged: HashSet<String> = case.staged.iter().map(|s| s.to_string()).collect();
        let disk: HashMap<String, DiskState> = case
            .disk
            .iter()
            .map(|(path, disk_case)| {
                let state = match disk_case {
                    DiskCase::Present(seed) => DiskState::Present {
                        md5: hashes(*seed).md5,
                    },
                    DiskCase::Missing => DiskState::Missing,
                    DiskCase::Disabled(seed) => DiskState::Disabled {
                        md5: hashes(*seed).md5,
                    },
                };
                (path.to_string(), state)
            })
            .collect();

        let result = plan(PlanInputs {
            old: old.as_ref(),
            target: &target,
            staged: &staged,
            disk: &disk,
            mode: case.mode,
            // The case-variant Delete guard has its own tests below.
            fs_case_insensitive: false,
            coexisting_disabled_twin_md5: &HashMap::new(),
        });

        match case.expect {
            Expect::Entry(action, reason) => {
                let entries = result
                    .unwrap_or_else(|e| panic!("case '{}': expected Ok, got Err({e})", case.name));

                // Never more than one entry per path, for every table case.
                let mut seen_paths = HashSet::new();
                for entry in &entries {
                    assert!(
                        seen_paths.insert(entry.path.clone()),
                        "case '{}': duplicate plan entry for path {}, got {entries:?}",
                        case.name,
                        entry.path
                    );
                }

                let entry = entries.iter().find(|e| e.path == path).unwrap_or_else(|| {
                    panic!("case '{}': no entry for {path}, got {entries:?}", case.name)
                });
                assert_eq!(
                    entry.action, action,
                    "case '{}': action mismatch",
                    case.name
                );
                assert_eq!(
                    entry.reason, reason,
                    "case '{}': reason mismatch",
                    case.name
                );
            }
            Expect::Error => {
                result
                    .err()
                    .unwrap_or_else(|| panic!("case '{}': expected Err, got Ok", case.name));
            }
        }
    }

    // old ∩ target

    #[test]
    fn both_pristine_staged_replaces() {
        run(Case {
            name: "both pristine + staged -> Replace/PackUpdate",
            old: Some(&[(PATH, 1)]),
            target: &[(PATH, 2)],
            staged: &[PATH],
            disk: &[(PATH, DiskCase::Present(1))],
            mode: ApplyMode::VersionChange,
            expect: Expect::Entry(PlanAction::Replace, PlanReason::PackUpdate),
        });
    }

    // Pristine, the target differs and nothing is staged: an error. A path a
    // previous attempt already applied is caught earlier (disk == target), so
    // only a path staging failed to produce lands here.
    #[test]
    fn both_pristine_differs_unstaged_errors() {
        run(Case {
            name: "both pristine (disk == old), target differs, unstaged -> Error",
            old: Some(&[(PATH, 1)]),
            target: &[(PATH, 2)],
            staged: &[],
            disk: &[(PATH, DiskCase::Present(1))],
            mode: ApplyMode::VersionChange,
            expect: Expect::Error,
        });
    }

    // A disabled Replace moves the staged bytes to the `.disabled` twin, then
    // removes the bare file. Cut off between the two, the bare file holds
    // `old`, the twin holds `target` and nothing is staged. These tests build
    // `PlanInputs` directly to pass a twin md5.

    #[test]
    fn interrupted_disabled_replace_resumes_by_deleting_the_stale_bare_copy() {
        let old = packinfo(&[(PATH, 1)]);
        let target = packinfo(&[(PATH, 2)]);
        // The interrupted attempt consumed the staged file.
        let staged: HashSet<String> = HashSet::new();
        let mut disk = HashMap::new();
        disk.insert(PATH.to_string(), DiskState::Present { md5: hashes(1).md5 });
        let mut coexisting_disabled_twin_md5 = HashMap::new();
        // The twin already holds what `target` wants.
        coexisting_disabled_twin_md5.insert(PATH.to_string(), hashes(2).md5);

        let entries = plan(PlanInputs {
            old: Some(&old),
            target: &target,
            staged: &staged,
            disk: &disk,
            mode: ApplyMode::VersionChange,
            fs_case_insensitive: false,
            coexisting_disabled_twin_md5: &coexisting_disabled_twin_md5,
        })
        .expect("a twin already matching target must finish the interrupted replace, not error");

        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].path, PATH);
        assert_eq!(
            entries[0].action,
            PlanAction::Delete,
            "must only remove the stale bare copy — execute_plan's Delete arm leaves the twin \
             (which already has target's bytes) untouched"
        );
        assert_eq!(entries[0].reason, PlanReason::DisabledReplaceResumed);
    }

    #[test]
    fn interrupted_disabled_replace_finisher_survives_the_case_alias_guard_on_insensitive_fs() {
        // As above on a case-insensitive filesystem: `path` is in `target` under
        // its own spelling, so the case-variant guard leaves the finishing Delete
        // alone instead of turning it into a Keep aliased with itself.
        let old = packinfo(&[(PATH, 1)]);
        let target = packinfo(&[(PATH, 2)]);
        let staged: HashSet<String> = HashSet::new();
        let mut disk = HashMap::new();
        disk.insert(PATH.to_string(), DiskState::Present { md5: hashes(1).md5 });
        let mut coexisting_disabled_twin_md5 = HashMap::new();
        coexisting_disabled_twin_md5.insert(PATH.to_string(), hashes(2).md5);

        let entries = plan(PlanInputs {
            old: Some(&old),
            target: &target,
            staged: &staged,
            disk: &disk,
            mode: ApplyMode::VersionChange,
            fs_case_insensitive: true,
            coexisting_disabled_twin_md5: &coexisting_disabled_twin_md5,
        })
        .expect("a twin already matching target must finish the interrupted replace, not error");

        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].path, PATH);
        assert_eq!(
            entries[0].action,
            PlanAction::Delete,
            "the case-alias guard must not reinterpret a same-spelling finishing Delete as \
             Keep/CaseAliasedByTarget, got {:?}",
            entries[0]
        );
        assert_eq!(entries[0].reason, PlanReason::DisabledReplaceResumed);
    }

    #[test]
    fn coexisting_twin_with_mismatched_md5_still_errors() {
        // As above, but the twin doesn't match `target`: a staging gap, which
        // fails.
        let old = packinfo(&[(PATH, 1)]);
        let target = packinfo(&[(PATH, 2)]);
        let staged: HashSet<String> = HashSet::new();
        let mut disk = HashMap::new();
        disk.insert(PATH.to_string(), DiskState::Present { md5: hashes(1).md5 });
        let mut coexisting_disabled_twin_md5 = HashMap::new();
        coexisting_disabled_twin_md5.insert(PATH.to_string(), hashes(9).md5);

        let result = plan(PlanInputs {
            old: Some(&old),
            target: &target,
            staged: &staged,
            disk: &disk,
            mode: ApplyMode::VersionChange,
            fs_case_insensitive: false,
            coexisting_disabled_twin_md5: &coexisting_disabled_twin_md5,
        });

        assert!(
            result.is_err(),
            "a twin whose bytes don't match target must not be treated as an interrupted \
             replace, got {result:?}"
        );
    }

    #[test]
    fn both_pristine_unstaged_keeps_unchanged() {
        run(Case {
            name: "both pristine + unstaged (hash unchanged) -> Keep/Unchanged",
            old: Some(&[(PATH, 1)]),
            target: &[(PATH, 1)],
            staged: &[],
            disk: &[(PATH, DiskCase::Present(1))],
            mode: ApplyMode::VersionChange,
            expect: Expect::Entry(PlanAction::Keep, PlanReason::Unchanged),
        });
    }

    #[test]
    fn both_pristine_staged_identical_target_hash_keeps_unchanged() {
        run(Case {
            name: "both pristine + staged but target hash == old hash -> Keep/Unchanged",
            old: Some(&[(PATH, 1)]),
            target: &[(PATH, 1)],
            staged: &[PATH],
            disk: &[(PATH, DiskCase::Present(1))],
            mode: ApplyMode::VersionChange,
            expect: Expect::Entry(PlanAction::Keep, PlanReason::Unchanged),
        });
    }

    #[test]
    fn both_disk_already_matches_target_keeps_unchanged() {
        // A version change wrote the new bytes but stopped before saving the
        // record: disk == target, old still on record. Staged too, so this arm
        // must win over "pristine + staged" as well as modified-by-user.
        run(Case {
            name: "old=1, target=2, disk == target (staged) -> Keep/Unchanged, not ModifiedByUser",
            old: Some(&[(PATH, 1)]),
            target: &[(PATH, 2)],
            staged: &[PATH],
            disk: &[(PATH, DiskCase::Present(2))],
            mode: ApplyMode::VersionChange,
            expect: Expect::Entry(PlanAction::Keep, PlanReason::Unchanged),
        });
    }

    #[test]
    fn both_modified_keeps_modified_by_user() {
        run(Case {
            name: "both, disk modified relative to old -> Keep/ModifiedByUser",
            old: Some(&[(PATH, 1)]),
            target: &[(PATH, 2)],
            staged: &[PATH],
            disk: &[(PATH, DiskCase::Present(9))],
            mode: ApplyMode::VersionChange,
            expect: Expect::Entry(
                PlanAction::Keep,
                PlanReason::ModifiedByUser {
                    original: hashes(1).md5,
                    current: hashes(9).md5,
                },
            ),
        });
    }

    #[test]
    fn both_missing_keeps_deleted_by_user() {
        run(Case {
            name: "both, disk missing -> Keep/DeletedByUser",
            old: Some(&[(PATH, 1)]),
            target: &[(PATH, 2)],
            staged: &[PATH],
            disk: &[(PATH, DiskCase::Missing)],
            mode: ApplyMode::VersionChange,
            expect: Expect::Entry(PlanAction::Keep, PlanReason::DeletedByUser),
        });
    }

    #[test]
    fn both_disabled_keeps_disabled_by_user() {
        run(Case {
            name: "both, disk disabled -> Keep/DisabledByUser",
            old: Some(&[(PATH, 1)]),
            target: &[(PATH, 2)],
            staged: &[],
            disk: &[(PATH, DiskCase::Disabled(1))],
            mode: ApplyMode::VersionChange,
            expect: Expect::Entry(PlanAction::Keep, PlanReason::DisabledByUser),
        });
    }

    // old \ target (dropped)

    #[test]
    fn drop_pristine_deletes_pack_dropped() {
        run(Case {
            name: "dropped, disk pristine -> Delete/PackDropped",
            old: Some(&[(PATH, 1)]),
            target: &[],
            staged: &[],
            disk: &[(PATH, DiskCase::Present(1))],
            mode: ApplyMode::VersionChange,
            expect: Expect::Entry(PlanAction::Delete, PlanReason::PackDropped),
        });
    }

    #[test]
    fn drop_modified_keeps_dropped_but_modified() {
        run(Case {
            name: "dropped, disk modified -> Keep/DroppedButModified",
            old: Some(&[(PATH, 1)]),
            target: &[],
            staged: &[],
            disk: &[(PATH, DiskCase::Present(9))],
            mode: ApplyMode::VersionChange,
            expect: Expect::Entry(
                PlanAction::Keep,
                PlanReason::DroppedButModified {
                    original: hashes(1).md5,
                    current: hashes(9).md5,
                },
            ),
        });
    }

    #[test]
    fn drop_missing_keeps_deleted_by_user() {
        run(Case {
            name: "dropped, disk missing -> Keep/DeletedByUser",
            old: Some(&[(PATH, 1)]),
            target: &[],
            staged: &[],
            disk: &[(PATH, DiskCase::Missing)],
            mode: ApplyMode::VersionChange,
            expect: Expect::Entry(PlanAction::Keep, PlanReason::DeletedByUser),
        });
    }

    #[test]
    fn drop_disabled_keeps_disabled_by_user() {
        run(Case {
            name: "dropped, disk disabled -> Keep/DisabledByUser",
            old: Some(&[(PATH, 1)]),
            target: &[],
            staged: &[],
            disk: &[(PATH, DiskCase::Disabled(1))],
            mode: ApplyMode::VersionChange,
            expect: Expect::Entry(PlanAction::Keep, PlanReason::DisabledByUser),
        });
    }

    // target \ old (new)

    #[test]
    fn new_missing_staged_creates_pack_update() {
        run(Case {
            name: "new (old present but lacks path), missing + staged -> Create/PackUpdate",
            old: Some(&[]),
            target: &[(PATH, 2)],
            staged: &[PATH],
            disk: &[(PATH, DiskCase::Missing)],
            mode: ApplyMode::VersionChange,
            expect: Expect::Entry(PlanAction::Create, PlanReason::PackUpdate),
        });
    }

    #[test]
    fn new_missing_unstaged_errors() {
        run(Case {
            name: "new, missing + unstaged -> Error",
            old: Some(&[]),
            target: &[(PATH, 2)],
            staged: &[],
            disk: &[(PATH, DiskCase::Missing)],
            mode: ApplyMode::VersionChange,
            expect: Expect::Error,
        });
    }

    #[test]
    fn new_present_keeps_preserved_existing() {
        run(Case {
            name: "new, disk present -> Keep/PreservedExisting",
            old: Some(&[]),
            target: &[(PATH, 2)],
            staged: &[],
            disk: &[(PATH, DiskCase::Present(9))],
            mode: ApplyMode::VersionChange,
            expect: Expect::Entry(PlanAction::Keep, PlanReason::PreservedExisting),
        });
    }

    #[test]
    fn new_disabled_keeps_preserved_existing() {
        run(Case {
            name: "new, disk disabled -> Keep/PreservedExisting",
            old: Some(&[]),
            target: &[(PATH, 2)],
            staged: &[],
            disk: &[(PATH, DiskCase::Disabled(9))],
            mode: ApplyMode::VersionChange,
            expect: Expect::Entry(PlanAction::Keep, PlanReason::PreservedExisting),
        });
    }

    // old = None (fresh install)

    #[test]
    fn old_none_missing_staged_creates() {
        run(Case {
            name: "old=None, missing + staged -> Create/PackUpdate",
            old: None,
            target: &[(PATH, 2)],
            staged: &[PATH],
            disk: &[],
            mode: ApplyMode::VersionChange,
            expect: Expect::Entry(PlanAction::Create, PlanReason::PackUpdate),
        });
    }

    #[test]
    fn old_none_present_keeps_preserved_existing() {
        run(Case {
            name: "old=None, disk present -> Keep/PreservedExisting",
            old: None,
            target: &[(PATH, 2)],
            staged: &[],
            disk: &[(PATH, DiskCase::Present(9))],
            mode: ApplyMode::VersionChange,
            expect: Expect::Entry(PlanAction::Keep, PlanReason::PreservedExisting),
        });
    }

    // saves folder and output shape

    #[test]
    fn saves_folder_is_always_kept() {
        const SAVE_PATH: &str = "/saves/world/level.dat";
        let disk_states = [
            DiskState::Present { md5: hashes(1).md5 },
            DiskState::Missing,
            DiskState::Disabled { md5: hashes(1).md5 },
        ];
        let staged: HashSet<String> = HashSet::new();

        for disk_state in disk_states {
            let mut disk = HashMap::new();
            disk.insert(SAVE_PATH.to_string(), disk_state);

            // In both old and target.
            let old = packinfo(&[(SAVE_PATH, 1)]);
            let target = packinfo(&[(SAVE_PATH, 2)]);
            let entries = plan(PlanInputs {
                old: Some(&old),
                target: &target,
                staged: &staged,
                disk: &disk,
                mode: ApplyMode::VersionChange,
                fs_case_insensitive: false,
                coexisting_disabled_twin_md5: &HashMap::new(),
            })
            .unwrap_or_else(|e| panic!("saves folder entries must never error, got {e}"));
            let entry = entries
                .iter()
                .find(|e| e.path == SAVE_PATH)
                .expect("saves entry must be present (in both old and target)");
            assert_eq!(entry.action, PlanAction::Keep);
            assert_eq!(entry.reason, PlanReason::InSaveFolder);

            // Dropped: only in old.
            let old_dropped = packinfo(&[(SAVE_PATH, 1)]);
            let target_dropped = packinfo(&[]);
            let entries = plan(PlanInputs {
                old: Some(&old_dropped),
                target: &target_dropped,
                staged: &staged,
                disk: &disk,
                mode: ApplyMode::VersionChange,
                fs_case_insensitive: false,
                coexisting_disabled_twin_md5: &HashMap::new(),
            })
            .unwrap_or_else(|e| panic!("saves folder entries must never error, got {e}"));
            let entry = entries
                .iter()
                .find(|e| e.path == SAVE_PATH)
                .expect("saves entry must be present (dropped from target)");
            assert_eq!(entry.action, PlanAction::Keep);
            assert_eq!(entry.reason, PlanReason::InSaveFolder);
        }
    }

    #[test]
    fn output_is_sorted_by_path() {
        let target = packinfo(&[("/mods/z.jar", 1), ("/mods/a.jar", 2), ("/mods/m.jar", 3)]);
        let staged: HashSet<String> = ["/mods/z.jar", "/mods/a.jar", "/mods/m.jar"]
            .into_iter()
            .map(String::from)
            .collect();
        let disk: HashMap<String, DiskState> = HashMap::new();

        let entries = plan(PlanInputs {
            old: None,
            target: &target,
            staged: &staged,
            disk: &disk,
            mode: ApplyMode::VersionChange,
            fs_case_insensitive: false,
            coexisting_disabled_twin_md5: &HashMap::new(),
        })
        .expect("all staged, must not error");

        let paths: Vec<&str> = entries.iter().map(|e| e.path.as_str()).collect();
        assert_eq!(paths, vec!["/mods/a.jar", "/mods/m.jar", "/mods/z.jar"]);
    }

    #[test]
    fn paths_outside_old_or_target_never_appear() {
        let target = packinfo(&[(PATH, 1)]);
        let staged: HashSet<String> = [PATH].into_iter().map(String::from).collect();
        let mut disk = HashMap::new();
        disk.insert(PATH.to_string(), DiskState::Missing);
        disk.insert(
            "/mods/ghost.jar".to_string(),
            DiskState::Present { md5: hashes(9).md5 },
        );

        let entries = plan(PlanInputs {
            old: None,
            target: &target,
            staged: &staged,
            disk: &disk,
            mode: ApplyMode::VersionChange,
            fs_case_insensitive: false,
            coexisting_disabled_twin_md5: &HashMap::new(),
        })
        .expect("staged present, must not error");

        assert_eq!(entries.len(), 1);
        assert!(entries.iter().all(|e| e.path != "/mods/ghost.jar"));
    }

    // Repair, re_enable_disabled: false, paths in target. Each case gives
    // `old` a third hash, so comparing against `old` instead of `target` fails.

    #[test]
    fn repair_pristine_keeps_unchanged() {
        run(Case {
            name: "repair, disk matches target (old is stale/different) -> Keep/Unchanged",
            old: Some(&[(PATH, 5)]),
            target: &[(PATH, 2)],
            staged: &[],
            disk: &[(PATH, DiskCase::Present(2))],
            mode: ApplyMode::Repair {
                re_enable_disabled: false,
            },
            expect: Expect::Entry(PlanAction::Keep, PlanReason::Unchanged),
        });
    }

    #[test]
    fn repair_damaged_staged_replaces_overwrote() {
        run(Case {
            name: "repair, disk damaged vs target + staged -> Replace/RepairOverwrote",
            old: Some(&[(PATH, 5)]),
            target: &[(PATH, 2)],
            staged: &[PATH],
            disk: &[(PATH, DiskCase::Present(9))],
            mode: ApplyMode::Repair {
                re_enable_disabled: false,
            },
            expect: Expect::Entry(
                PlanAction::Replace,
                PlanReason::RepairOverwrote {
                    original: hashes(2).md5,
                    current: hashes(9).md5,
                },
            ),
        });
    }

    #[test]
    fn repair_damaged_unstaged_errors() {
        run(Case {
            name: "repair, disk damaged vs target + unstaged -> Error",
            old: Some(&[(PATH, 5)]),
            target: &[(PATH, 2)],
            staged: &[],
            disk: &[(PATH, DiskCase::Present(9))],
            mode: ApplyMode::Repair {
                re_enable_disabled: false,
            },
            expect: Expect::Error,
        });
    }

    #[test]
    fn repair_missing_staged_creates_restored() {
        run(Case {
            name: "repair, disk missing + staged -> Create/RepairRestored",
            old: Some(&[(PATH, 5)]),
            target: &[(PATH, 2)],
            staged: &[PATH],
            disk: &[(PATH, DiskCase::Missing)],
            mode: ApplyMode::Repair {
                re_enable_disabled: false,
            },
            expect: Expect::Entry(PlanAction::Create, PlanReason::RepairRestored),
        });
    }

    #[test]
    fn repair_missing_unstaged_errors() {
        run(Case {
            name: "repair, disk missing + unstaged -> Error",
            old: Some(&[(PATH, 5)]),
            target: &[(PATH, 2)],
            staged: &[],
            disk: &[(PATH, DiskCase::Missing)],
            mode: ApplyMode::Repair {
                re_enable_disabled: false,
            },
            expect: Expect::Error,
        });
    }

    #[test]
    fn repair_disabled_pristine_keeps_disabled_by_user() {
        run(Case {
            name: "repair(no re-enable), disabled twin matches target -> Keep/DisabledByUser",
            old: Some(&[(PATH, 5)]),
            target: &[(PATH, 2)],
            staged: &[],
            disk: &[(PATH, DiskCase::Disabled(2))],
            mode: ApplyMode::Repair {
                re_enable_disabled: false,
            },
            expect: Expect::Entry(PlanAction::Keep, PlanReason::DisabledByUser),
        });
    }

    #[test]
    fn repair_disabled_damaged_staged_replaces_disabled_overwrote() {
        run(Case {
            name: "repair(no re-enable), disabled twin damaged + staged -> ReplaceDisabled/RepairOverwrote",
            old: Some(&[(PATH, 5)]),
            target: &[(PATH, 2)],
            staged: &[PATH],
            disk: &[(PATH, DiskCase::Disabled(9))],
            mode: ApplyMode::Repair {
                re_enable_disabled: false,
            },
            expect: Expect::Entry(
                PlanAction::ReplaceDisabled,
                PlanReason::RepairOverwrote {
                    original: hashes(2).md5,
                    current: hashes(9).md5,
                },
            ),
        });
    }

    #[test]
    fn repair_disabled_damaged_unstaged_errors() {
        run(Case {
            name: "repair(no re-enable), disabled twin damaged + unstaged -> Error",
            old: Some(&[(PATH, 5)]),
            target: &[(PATH, 2)],
            staged: &[],
            disk: &[(PATH, DiskCase::Disabled(9))],
            mode: ApplyMode::Repair {
                re_enable_disabled: false,
            },
            expect: Expect::Error,
        });
    }

    // Repair, paths in old but not target: as a version change's dropped
    // paths, whatever `re_enable_disabled` is.

    #[test]
    fn repair_stale_old_pristine_deletes_pack_dropped() {
        run(Case {
            name: "repair, target dropped path, disk pristine vs old -> Delete/PackDropped",
            old: Some(&[(PATH, 1)]),
            target: &[],
            staged: &[],
            disk: &[(PATH, DiskCase::Present(1))],
            mode: ApplyMode::Repair {
                re_enable_disabled: false,
            },
            expect: Expect::Entry(PlanAction::Delete, PlanReason::PackDropped),
        });
    }

    #[test]
    fn repair_stale_old_modified_keeps_dropped_but_modified() {
        run(Case {
            name: "repair, target dropped path, disk modified vs old -> Keep/DroppedButModified",
            old: Some(&[(PATH, 1)]),
            target: &[],
            staged: &[],
            disk: &[(PATH, DiskCase::Present(9))],
            mode: ApplyMode::Repair {
                re_enable_disabled: false,
            },
            expect: Expect::Entry(
                PlanAction::Keep,
                PlanReason::DroppedButModified {
                    original: hashes(1).md5,
                    current: hashes(9).md5,
                },
            ),
        });
    }

    #[test]
    fn repair_stale_old_missing_keeps_deleted_by_user() {
        run(Case {
            name: "repair, target dropped path, disk missing -> Keep/DeletedByUser",
            old: Some(&[(PATH, 1)]),
            target: &[],
            staged: &[],
            disk: &[(PATH, DiskCase::Missing)],
            mode: ApplyMode::Repair {
                re_enable_disabled: false,
            },
            expect: Expect::Entry(PlanAction::Keep, PlanReason::DeletedByUser),
        });
    }

    #[test]
    fn repair_stale_old_disabled_keeps_disabled_by_user() {
        run(Case {
            name: "repair, target dropped path, disk disabled -> Keep/DisabledByUser",
            old: Some(&[(PATH, 1)]),
            target: &[],
            staged: &[],
            disk: &[(PATH, DiskCase::Disabled(1))],
            mode: ApplyMode::Repair {
                re_enable_disabled: false,
            },
            expect: Expect::Entry(PlanAction::Keep, PlanReason::DisabledByUser),
        });
    }

    // Repair, saves folder: kept even when damaged, with either
    // re_enable_disabled setting.

    #[test]
    fn repair_saves_folder_kept_even_when_damaged() {
        const SAVE_PATH: &str = "/saves/world/level.dat";
        let staged: HashSet<String> = HashSet::new();
        // All "damaged" relative to target (seed 2): present-but-wrong-hash,
        // missing entirely, or disabled-but-wrong-hash.
        let disk_states = [
            DiskState::Present { md5: hashes(9).md5 },
            DiskState::Missing,
            DiskState::Disabled { md5: hashes(9).md5 },
        ];

        for disk_state in disk_states {
            let mut disk = HashMap::new();
            disk.insert(SAVE_PATH.to_string(), disk_state);

            let old = packinfo(&[(SAVE_PATH, 1)]);
            let target = packinfo(&[(SAVE_PATH, 2)]);

            for re_enable_disabled in [false, true] {
                let entries = plan(PlanInputs {
                    old: Some(&old),
                    target: &target,
                    staged: &staged,
                    disk: &disk,
                    mode: ApplyMode::Repair { re_enable_disabled },
                    fs_case_insensitive: false,
                    coexisting_disabled_twin_md5: &HashMap::new(),
                })
                .unwrap_or_else(|e| {
                    panic!("saves folder entries must never error in repair mode, got {e}")
                });
                let entry = entries
                    .iter()
                    .find(|e| e.path == SAVE_PATH)
                    .expect("saves entry must be present");
                assert_eq!(entry.action, PlanAction::Keep);
                assert_eq!(entry.reason, PlanReason::InSaveFolder);
            }
        }
    }

    // Saves folder, disk missing: a `/saves` path is kept when disk holds bytes
    // or `old` recorded it (a deleted world stays deleted). One `old` never
    // knew goes through the normal rows, so a world the pack stages is created.

    #[test]
    fn old_none_saves_missing_staged_creates_pack_update() {
        run_for_path(
            Case {
                name: "old=None, /saves path missing + staged -> Create/PackUpdate",
                old: None,
                target: &[(SAVE_PATH, 2)],
                staged: &[SAVE_PATH],
                disk: &[],
                mode: ApplyMode::VersionChange,
                expect: Expect::Entry(PlanAction::Create, PlanReason::PackUpdate),
            },
            SAVE_PATH,
        );
    }

    #[test]
    fn old_none_saves_missing_unstaged_errors() {
        run_for_path(
            Case {
                name: "old=None, /saves path missing + unstaged -> Error",
                old: None,
                target: &[(SAVE_PATH, 2)],
                staged: &[],
                disk: &[],
                mode: ApplyMode::VersionChange,
                expect: Expect::Error,
            },
            SAVE_PATH,
        );
    }

    #[test]
    fn saves_new_in_target_only_missing_staged_creates_pack_update() {
        run_for_path(
            Case {
                name: "/saves path new in target (old present but lacks path), missing + staged -> Create/PackUpdate",
                old: Some(&[]),
                target: &[(SAVE_PATH, 2)],
                staged: &[SAVE_PATH],
                disk: &[],
                mode: ApplyMode::VersionChange,
                expect: Expect::Entry(PlanAction::Create, PlanReason::PackUpdate),
            },
            SAVE_PATH,
        );
    }

    #[test]
    fn old_none_saves_missing_staged_repair_creates_restored() {
        // An imported instance (`old = None`) repaired against a version that
        // ships a world it never had: Create/RepairRestored.
        run_for_path(
            Case {
                name: "old=None, /saves path missing + staged, Repair -> Create/RepairRestored",
                old: None,
                target: &[(SAVE_PATH, 2)],
                staged: &[SAVE_PATH],
                disk: &[],
                mode: ApplyMode::Repair {
                    re_enable_disabled: false,
                },
                expect: Expect::Entry(PlanAction::Create, PlanReason::RepairRestored),
            },
            SAVE_PATH,
        );
    }

    #[test]
    fn saves_in_old_and_target_missing_staged_version_change_keeps_in_save_folder() {
        run_for_path(
            Case {
                name: "/saves path in old ∩ target, missing + staged, VersionChange -> Keep/InSaveFolder (never resurrect)",
                old: Some(&[(SAVE_PATH, 1)]),
                target: &[(SAVE_PATH, 2)],
                staged: &[SAVE_PATH],
                disk: &[],
                mode: ApplyMode::VersionChange,
                expect: Expect::Entry(PlanAction::Keep, PlanReason::InSaveFolder),
            },
            SAVE_PATH,
        );
    }

    #[test]
    fn saves_in_old_and_target_missing_staged_repair_no_reenable_keeps_in_save_folder() {
        run_for_path(
            Case {
                name: "/saves path in old ∩ target, missing + staged, Repair(no re-enable) -> Keep/InSaveFolder (never resurrect)",
                old: Some(&[(SAVE_PATH, 1)]),
                target: &[(SAVE_PATH, 2)],
                staged: &[SAVE_PATH],
                disk: &[],
                mode: ApplyMode::Repair {
                    re_enable_disabled: false,
                },
                expect: Expect::Entry(PlanAction::Keep, PlanReason::InSaveFolder),
            },
            SAVE_PATH,
        );
    }

    #[test]
    fn saves_in_old_and_target_missing_staged_repair_reenable_keeps_in_save_folder() {
        run_for_path(
            Case {
                name: "/saves path in old ∩ target, missing + staged, Repair(re-enable) -> Keep/InSaveFolder (never resurrect)",
                old: Some(&[(SAVE_PATH, 1)]),
                target: &[(SAVE_PATH, 2)],
                staged: &[SAVE_PATH],
                disk: &[],
                mode: ApplyMode::Repair {
                    re_enable_disabled: true,
                },
                expect: Expect::Entry(PlanAction::Keep, PlanReason::InSaveFolder),
            },
            SAVE_PATH,
        );
    }

    // Saves folder, path only in `target`, bytes on disk: kept in every mode
    // whatever the hash (Present matching target, Present with other bytes,
    // Disabled).

    #[test]
    fn saves_target_only_present_or_disabled_always_protected() {
        let staged: HashSet<String> = HashSet::new();
        let target = packinfo(&[(SAVE_PATH, 2)]);

        let disk_states = [
            DiskState::Present { md5: hashes(2).md5 }, // pristine vs. target
            DiskState::Present { md5: hashes(9).md5 }, // modified vs. target
            DiskState::Disabled { md5: hashes(9).md5 },
        ];

        for disk_state in disk_states {
            let mut disk = HashMap::new();
            disk.insert(SAVE_PATH.to_string(), disk_state);

            for mode in [
                ApplyMode::VersionChange,
                ApplyMode::Repair {
                    re_enable_disabled: false,
                },
                ApplyMode::Repair {
                    re_enable_disabled: true,
                },
            ] {
                let entries = plan(PlanInputs {
                    old: None,
                    target: &target,
                    staged: &staged,
                    disk: &disk,
                    mode,
                    fs_case_insensitive: false,
                    coexisting_disabled_twin_md5: &HashMap::new(),
                })
                .unwrap_or_else(|e| panic!("target-only saves entries must never error, got {e}"));
                let entry = entries
                    .iter()
                    .find(|e| e.path == SAVE_PATH)
                    .expect("saves entry must be present (target-only)");
                assert_eq!(entry.action, PlanAction::Keep);
                assert_eq!(entry.reason, PlanReason::InSaveFolder);
            }
        }
    }

    // The saves check matches a path segment, not a raw prefix.

    #[test]
    fn saves_folder_itself_is_protected() {
        run_for_path(
            Case {
                name: "/saves/world/level.dat is protected -> Keep/InSaveFolder",
                old: Some(&[("/saves/world/level.dat", 1)]),
                target: &[("/saves/world/level.dat", 2)],
                staged: &[],
                disk: &[("/saves/world/level.dat", DiskCase::Present(1))],
                mode: ApplyMode::VersionChange,
                expect: Expect::Entry(PlanAction::Keep, PlanReason::InSaveFolder),
            },
            "/saves/world/level.dat",
        );
    }

    #[test]
    fn saves_sibling_prefix_is_not_protected() {
        // `/savesbackup/x` and `/saves.zip` share the prefix but are outside the
        // saves folder, so they are decided normally.
        run_for_path(
            Case {
                name: "/savesbackup/x: disk modified vs. old and target -> ModifiedByUser, not InSaveFolder",
                old: Some(&[("/savesbackup/x", 1)]),
                target: &[("/savesbackup/x", 2)],
                staged: &[],
                disk: &[("/savesbackup/x", DiskCase::Present(3))],
                mode: ApplyMode::VersionChange,
                expect: Expect::Entry(
                    PlanAction::Keep,
                    PlanReason::ModifiedByUser {
                        original: hashes(1).md5,
                        current: hashes(3).md5,
                    },
                ),
            },
            "/savesbackup/x",
        );

        run_for_path(
            Case {
                name: "/saves.zip: disabled on disk -> DisabledByUser, not InSaveFolder",
                old: Some(&[("/saves.zip", 1)]),
                target: &[("/saves.zip", 2)],
                staged: &[],
                disk: &[("/saves.zip", DiskCase::Disabled(9))],
                mode: ApplyMode::VersionChange,
                expect: Expect::Entry(PlanAction::Keep, PlanReason::DisabledByUser),
            },
            "/saves.zip",
        );
    }

    // Repair, re_enable_disabled: true

    #[test]
    fn repair_reenable_pristine_unstaged_reenables() {
        run(Case {
            name: "repair(re-enable), disabled twin pristine + unstaged -> ReEnable/ReEnabled (no error)",
            old: Some(&[(PATH, 5)]),
            target: &[(PATH, 2)],
            staged: &[],
            disk: &[(PATH, DiskCase::Disabled(2))],
            mode: ApplyMode::Repair {
                re_enable_disabled: true,
            },
            expect: Expect::Entry(PlanAction::ReEnable, PlanReason::ReEnabled),
        });
    }

    #[test]
    fn repair_reenable_damaged_staged_reenables() {
        run(Case {
            name: "repair(re-enable), disabled twin damaged + staged -> ReEnable/ReEnabled",
            old: Some(&[(PATH, 5)]),
            target: &[(PATH, 2)],
            staged: &[PATH],
            disk: &[(PATH, DiskCase::Disabled(9))],
            mode: ApplyMode::Repair {
                re_enable_disabled: true,
            },
            expect: Expect::Entry(PlanAction::ReEnable, PlanReason::ReEnabled),
        });
    }

    #[test]
    fn repair_reenable_damaged_unstaged_errors() {
        run(Case {
            name: "repair(re-enable), disabled twin damaged + unstaged -> Error (modified twin needs pack bytes)",
            old: Some(&[(PATH, 5)]),
            target: &[(PATH, 2)],
            staged: &[],
            disk: &[(PATH, DiskCase::Disabled(9))],
            mode: ApplyMode::Repair {
                re_enable_disabled: true,
            },
            expect: Expect::Error,
        });
    }

    // Present and missing rows are the same as with `re_enable_disabled:
    // false` (it only affects the Disabled arm).

    #[test]
    fn repair_reenable_true_pristine_keeps_unchanged() {
        run(Case {
            name: "repair(re-enable=true), disk matches target -> Keep/Unchanged",
            old: Some(&[(PATH, 5)]),
            target: &[(PATH, 2)],
            staged: &[],
            disk: &[(PATH, DiskCase::Present(2))],
            mode: ApplyMode::Repair {
                re_enable_disabled: true,
            },
            expect: Expect::Entry(PlanAction::Keep, PlanReason::Unchanged),
        });
    }

    #[test]
    fn repair_reenable_true_damaged_staged_replaces_overwrote() {
        run(Case {
            name: "repair(re-enable=true), disk damaged + staged -> Replace/RepairOverwrote",
            old: Some(&[(PATH, 5)]),
            target: &[(PATH, 2)],
            staged: &[PATH],
            disk: &[(PATH, DiskCase::Present(9))],
            mode: ApplyMode::Repair {
                re_enable_disabled: true,
            },
            expect: Expect::Entry(
                PlanAction::Replace,
                PlanReason::RepairOverwrote {
                    original: hashes(2).md5,
                    current: hashes(9).md5,
                },
            ),
        });
    }

    #[test]
    fn repair_reenable_true_damaged_unstaged_errors() {
        run(Case {
            name: "repair(re-enable=true), disk damaged + unstaged -> Error",
            old: Some(&[(PATH, 5)]),
            target: &[(PATH, 2)],
            staged: &[],
            disk: &[(PATH, DiskCase::Present(9))],
            mode: ApplyMode::Repair {
                re_enable_disabled: true,
            },
            expect: Expect::Error,
        });
    }

    #[test]
    fn repair_reenable_true_missing_staged_creates_restored() {
        run(Case {
            name: "repair(re-enable=true), disk missing + staged -> Create/RepairRestored",
            old: Some(&[(PATH, 5)]),
            target: &[(PATH, 2)],
            staged: &[PATH],
            disk: &[(PATH, DiskCase::Missing)],
            mode: ApplyMode::Repair {
                re_enable_disabled: true,
            },
            expect: Expect::Entry(PlanAction::Create, PlanReason::RepairRestored),
        });
    }

    #[test]
    fn repair_reenable_true_missing_unstaged_errors() {
        run(Case {
            name: "repair(re-enable=true), disk missing + unstaged -> Error",
            old: Some(&[(PATH, 5)]),
            target: &[(PATH, 2)],
            staged: &[],
            disk: &[(PATH, DiskCase::Missing)],
            mode: ApplyMode::Repair {
                re_enable_disabled: true,
            },
            expect: Expect::Error,
        });
    }

    // At most one entry per path, over one plan of several paths across the
    // Repair buckets (including a path in both `old` and `target`).

    #[test]
    fn repair_output_has_at_most_one_entry_per_path() {
        const PRISTINE: &str = "/mods/pristine.jar";
        const DAMAGED: &str = "/mods/damaged.jar";
        const NEW: &str = "/mods/new.jar";
        const DROPPED: &str = "/mods/dropped.jar";
        const DISABLED: &str = "/mods/disabled.jar";
        const SAVE: &str = "/saves/world/level.dat";

        let old = packinfo(&[
            (PRISTINE, 5),
            (DAMAGED, 1),
            (DROPPED, 1),
            (DISABLED, 1),
            (SAVE, 1),
        ]);
        let target = packinfo(&[
            (PRISTINE, 2),
            (DAMAGED, 2),
            (NEW, 3),
            (DISABLED, 2),
            (SAVE, 1),
        ]);
        let staged: HashSet<String> = [DAMAGED, NEW, DISABLED]
            .into_iter()
            .map(String::from)
            .collect();

        let mut disk: HashMap<String, DiskState> = HashMap::new();
        disk.insert(
            PRISTINE.to_string(),
            DiskState::Present { md5: hashes(2).md5 },
        );
        disk.insert(
            DAMAGED.to_string(),
            DiskState::Present { md5: hashes(9).md5 },
        );
        // NEW absent from disk -> defaults to Missing.
        disk.insert(
            DROPPED.to_string(),
            DiskState::Present { md5: hashes(1).md5 },
        );
        disk.insert(
            DISABLED.to_string(),
            DiskState::Disabled { md5: hashes(9).md5 },
        );
        disk.insert(SAVE.to_string(), DiskState::Present { md5: hashes(1).md5 });

        let entries = plan(PlanInputs {
            old: Some(&old),
            target: &target,
            staged: &staged,
            disk: &disk,
            mode: ApplyMode::Repair {
                re_enable_disabled: true,
            },
            fs_case_insensitive: false,
            coexisting_disabled_twin_md5: &HashMap::new(),
        })
        .expect("all required staged sources present, must not error");

        let expected_paths: HashSet<String> = [PRISTINE, DAMAGED, NEW, DROPPED, DISABLED, SAVE]
            .into_iter()
            .map(String::from)
            .collect();
        assert_eq!(
            entries.len(),
            expected_paths.len(),
            "expected exactly one entry per path, got {entries:?}"
        );

        let mut seen = HashSet::new();
        for entry in &entries {
            assert!(
                seen.insert(entry.path.clone()),
                "duplicate plan entry for path {}, got {entries:?}",
                entry.path
            );
        }
        assert_eq!(seen, expected_paths);
    }

    // Case-variant Delete guard: on a case-insensitive filesystem a rename by
    // case only (`/Config/x.toml` -> `/config/x.toml`) is one file, so the old
    // spelling's Delete would erase what the new spelling's Create writes.

    #[test]
    fn case_only_rename_does_not_delete_on_insensitive_fs() {
        const OLD_PATH: &str = "/Config/x.toml";
        const NEW_PATH: &str = "/config/x.toml";

        let old = packinfo(&[(OLD_PATH, 1)]);
        let target = packinfo(&[(NEW_PATH, 2)]);
        let staged: HashSet<String> = [NEW_PATH].into_iter().map(String::from).collect();
        // One file on disk, pristine, under the old spelling, as a
        // case-insensitive scan reports it.
        let mut disk = HashMap::new();
        disk.insert(
            OLD_PATH.to_string(),
            DiskState::Present { md5: hashes(1).md5 },
        );

        let entries = plan(PlanInputs {
            old: Some(&old),
            target: &target,
            staged: &staged,
            disk: &disk,
            mode: ApplyMode::VersionChange,
            fs_case_insensitive: true,
            coexisting_disabled_twin_md5: &HashMap::new(),
        })
        .expect("a case-only rename must plan without error");

        assert!(
            entries.iter().all(|e| e.action != PlanAction::Delete),
            "no entry may be a Delete on an insensitive filesystem, got {entries:?}"
        );

        let old_entry = entries
            .iter()
            .find(|e| e.path == OLD_PATH)
            .expect("old spelling must still have an entry");
        assert_eq!(old_entry.action, PlanAction::Keep);
        assert_eq!(
            old_entry.reason,
            PlanReason::CaseAliasedByTarget {
                surviving_path: NEW_PATH.to_string(),
            }
        );

        let new_entry = entries
            .iter()
            .find(|e| e.path == NEW_PATH)
            .expect("new spelling must still have an entry");
        assert_eq!(new_entry.action, PlanAction::Replace);
        assert_eq!(new_entry.reason, PlanReason::PackUpdate);
    }

    #[test]
    fn case_only_rename_deletes_old_spelling_on_sensitive_fs() {
        // The same inputs with `fs_case_insensitive: false`: on ext4 the spellings
        // are two files and both actions run.
        const OLD_PATH: &str = "/Config/x.toml";
        const NEW_PATH: &str = "/config/x.toml";

        let old = packinfo(&[(OLD_PATH, 1)]);
        let target = packinfo(&[(NEW_PATH, 2)]);
        let staged: HashSet<String> = [NEW_PATH].into_iter().map(String::from).collect();
        let mut disk = HashMap::new();
        disk.insert(
            OLD_PATH.to_string(),
            DiskState::Present { md5: hashes(1).md5 },
        );

        let entries = plan(PlanInputs {
            old: Some(&old),
            target: &target,
            staged: &staged,
            disk: &disk,
            mode: ApplyMode::VersionChange,
            fs_case_insensitive: false,
            coexisting_disabled_twin_md5: &HashMap::new(),
        })
        .expect("a case-only rename must plan without error");

        let old_entry = entries
            .iter()
            .find(|e| e.path == OLD_PATH)
            .expect("old spelling must still have an entry");
        assert_eq!(old_entry.action, PlanAction::Delete);
        assert_eq!(old_entry.reason, PlanReason::PackDropped);

        let new_entry = entries
            .iter()
            .find(|e| e.path == NEW_PATH)
            .expect("new spelling must still have an entry");
        assert_eq!(new_entry.action, PlanAction::Create);
        assert_eq!(new_entry.reason, PlanReason::PackUpdate);
    }

    #[test]
    fn case_only_rename_prefers_lexicographically_smallest_surviving_spelling_on_fold_collision() {
        // A broken pack ships two spellings of one folded path. `surviving_path`
        // must not depend on `HashMap` order.
        const OLD_PATH: &str = "/Config/x.toml";
        // Uppercase sorts first in ASCII.
        const TARGET_SMALLER: &str = "/CONFIG/X.TOML";
        const TARGET_LARGER: &str = "/config/x.toml";

        let old = packinfo(&[(OLD_PATH, 1)]);
        let target = packinfo(&[(TARGET_SMALLER, 2), (TARGET_LARGER, 3)]);
        let staged: HashSet<String> = [TARGET_SMALLER, TARGET_LARGER]
            .into_iter()
            .map(String::from)
            .collect();
        let mut disk = HashMap::new();
        disk.insert(
            OLD_PATH.to_string(),
            DiskState::Present { md5: hashes(1).md5 },
        );

        let result = plan(PlanInputs {
            old: Some(&old),
            target: &target,
            staged: &staged,
            disk: &disk,
            mode: ApplyMode::VersionChange,
            fs_case_insensitive: true,
            coexisting_disabled_twin_md5: &HashMap::new(),
        });
        assert!(matches!(
            result,
            Err(PlanError::AmbiguousCaseOwnership { .. })
        ));
    }

    #[test]
    fn case_alias_pristine_update_and_save_protection() {
        for (old_path, target_path, mode, expected) in [
            (
                "/Config/x.cfg",
                "/config/x.cfg",
                ApplyMode::VersionChange,
                PlanAction::Replace,
            ),
            (
                "/Saves/world/level.dat",
                "/Saves/world/level.dat",
                ApplyMode::Repair {
                    re_enable_disabled: false,
                },
                PlanAction::Keep,
            ),
        ] {
            let old = packinfo(&[(old_path, 1)]);
            let target = packinfo(&[(target_path, 2)]);
            let staged = [target_path.to_owned()].into_iter().collect();
            let disk = [old_path, target_path]
                .into_iter()
                .map(|p| (p.to_owned(), DiskState::Present { md5: hashes(1).md5 }))
                .collect();
            let entries = plan(PlanInputs {
                old: Some(&old),
                target: &target,
                staged: &staged,
                disk: &disk,
                coexisting_disabled_twin_md5: &HashMap::new(),
                mode,
                fs_case_insensitive: true,
            })
            .unwrap();
            assert_eq!(
                entries
                    .iter()
                    .find(|e| e.path == target_path)
                    .unwrap()
                    .action,
                expected,
                "{target_path}"
            );
        }
    }
}
