//! Finds which version of an instance's Modrinth pack shipped each of its
//! untracked files, including versions other than the installed one: the
//! extra files after a downgrade often came from a newer version.
//!
//! [`match_against_index`] matches hashes against one `.mrpack`; the rest
//! downloads and parses the candidate archives (installed version first, then
//! newest first) and collects [`OriginResults`].

use std::collections::{HashMap, HashSet};
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;

use anyhow::{Context, bail};
use carbon_platforms::modrinth::{
    project::ProjectVersionsFilters,
    search::ProjectID,
    version::{ModpackIndex, Version, VersionFile},
};
use futures::stream::{self, StreamExt};
use sha2::{Digest, Sha512};
use tokio::task::spawn_blocking;

use crate::api::keys::instance::GET_REPAIR_PREVIEW;
use crate::api::translation::Translation;
use crate::domain::instance::InstanceId;
use crate::domain::instance::info::{Modpack, ModrinthModpack};
use crate::domain::vtask::VisualTaskId;
use crate::managers::AppInner;
use crate::managers::ManagerRef;
use crate::managers::instance::{InstanceManager, InvalidInstanceIdError};
use crate::managers::minecraft::modrinth::{
    MAX_HASHED_ENTRY_BYTES, is_symlink_mode, secure_path_join,
};
use crate::managers::vtask::{TaskState, VisualTask};

use super::OriginVerdict;

/// Cap on the decompressed bytes [`parse_mrpack`] hashes across all of one
/// archive's override entries. [`MAX_HASHED_ENTRY_BYTES`] bounds each entry;
/// this bounds the sum. No real pack comes near it: entries past the cap are
/// skipped with a warning, as an oversized entry is.
const MAX_TOTAL_HASHED_BYTES: u64 = 1024 * 1024 * 1024;

/// One instance's entry in
/// [`crate::managers::instance::InstanceManager::origin_checks`]. Each run of
/// [`ManagerRef::check_pack_origin`](super::super::InstanceManager) replaces
/// it whole.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct OriginResults {
    pub verdicts: HashMap<String, OriginVerdict>,
    pub checked_hashes: HashMap<String, [u8; 64]>,
    pub context: Option<super::PackProofContext>,
}

/// Returns the paths of `untracked` (path -> sha512) that one `.mrpack`
/// proves, through its index `files[]` or its override entries (hashed by the
/// caller). Both path and sha512 must agree: the same name with other bytes
/// is a different file.
pub fn match_against_index(
    untracked: &HashMap<String, [u8; 64]>,
    index: &ModpackIndex,
    override_hashes: &HashMap<String, [u8; 64]>,
) -> HashSet<String> {
    if untracked.is_empty() {
        return HashSet::new();
    }

    let mut matched = HashSet::new();

    // `ModrinthFile::path` is relative to the instance root with no leading
    // slash ("mods/x.jar"); `untracked`'s keys are packinfo-style ("/mods/x.jar").
    for file in &index.files {
        let key = format!("/{}", file.path);
        let Some(&hash) = untracked.get(&key) else {
            continue;
        };

        // Compare decoded bytes: hex case doesn't matter, and a malformed hash
        // is no match rather than a panic.
        let mut file_hash = [0u8; 64];
        if hex::decode_to_slice(&file.hashes.sha512, &mut file_hash).is_ok() && file_hash == hash {
            matched.insert(key);
        }
    }

    // `override_hashes` is already keyed in the same packinfo-style form.
    for (key, hash) in override_hashes {
        if let Some(&untracked_hash) = untracked.get(key) {
            if *hash == untracked_hash {
                matched.insert(key.clone());
            }
        }
    }

    matched
}

/// Records the verdict `version` proves for every `matched` path and removes
/// it from `remaining`. Never overwrites an existing verdict.
fn record_matches(
    verdicts: &mut HashMap<String, OriginVerdict>,
    remaining: &mut HashMap<String, [u8; 64]>,
    matched: HashSet<String>,
    version: &Version,
    current_version_id: &str,
) {
    let verdict = if version.id == current_version_id {
        OriginVerdict::CurrentVersion
    } else {
        OriginVerdict::ShippedIn {
            version_id: version.id.clone(),
            version_name: version.name.clone(),
        }
    };

    for path in matched {
        remaining.remove(&path);
        verdicts.entry(path).or_insert_with(|| verdict.clone());
    }
}

fn finalize_origin_verdicts(
    mut verdicts: HashMap<String, OriginVerdict>,
    installed_checked: bool,
) -> HashMap<String, OriginVerdict> {
    if !installed_checked {
        for verdict in verdicts.values_mut() {
            if !matches!(verdict, OriginVerdict::CurrentVersion) {
                *verdict = OriginVerdict::Incomplete;
            }
        }
    }
    verdicts
}

/// Every key of `all_untracked` without a verdict becomes
/// [`OriginVerdict::Unknown`]: no version checked in this run proved it.
fn fill_unmatched_as_unknown(
    verdicts: &mut HashMap<String, OriginVerdict>,
    all_untracked: impl Iterator<Item = String>,
) {
    for path in all_untracked {
        verdicts.entry(path).or_insert(OriginVerdict::Unknown);
    }
}

/// The file a version's download should verify against: the entry flagged
/// `primary`, or the first file. `None` when `files` is empty
/// (`unwrap_or(&files[0])` would panic there, as its argument is eager).
fn primary_file(files: &[VersionFile]) -> Option<&VersionFile> {
    if files.is_empty() {
        return None;
    }
    Some(files.iter().find(|f| f.primary).unwrap_or(&files[0]))
}

/// Sorts `versions` newest `date_published` first. Modrinth documents this
/// order, but [`run_check_pack_origin`]'s early exit must not rely on it.
fn sort_versions_newest_first(versions: &mut [Version]) {
    versions.sort_by(|a, b| b.date_published.cmp(&a.date_published));
}

/// Moves the version `current_version_id` to the front of `versions`, keeping
/// the rest in order. Call after [`sort_versions_newest_first`].
///
/// [`record_matches`] lets the first version that proves a path keep it. A
/// newer version often ships the same jar at the same path, and if checked
/// first it would label a file the current install needs as a leftover.
fn move_current_version_first(versions: &mut Vec<Version>, current_version_id: &str) {
    if let Some(pos) = versions.iter().position(|v| v.id == current_version_id) {
        let current = versions.remove(pos);
        versions.insert(0, current);
    }
}

/// Decodes a hex sha512 digest (as Modrinth's API sends it) into raw bytes.
fn decode_sha512_hex(hex_str: &str) -> anyhow::Result<[u8; 64]> {
    let mut buf = [0u8; 64];
    hex::decode_to_slice(hex_str, &mut buf)
        .with_context(|| format!("{hex_str:?} is not a valid sha512 hex digest"))?;
    Ok(buf)
}

/// Rebuilds a packinfo-style key (`/mods/x.jar`) from a zip entry path whose
/// `overrides/` prefix the caller stripped. `None` for anything but plain
/// `Normal` components ([`parse_mrpack`] has already checked the path).
fn packinfo_key_from_relative(path: &Path) -> Option<String> {
    let mut parts = Vec::new();
    for component in path.components() {
        match component {
            Component::Normal(part) => parts.push(part.to_str()?),
            _ => return None,
        }
    }
    if parts.is_empty() {
        return None;
    }
    Some(format!("/{}", parts.join("/")))
}

/// Hashes all of `reader`, failing instead of hashing more than `limit`
/// bytes (a decompression-bomb guard like
/// [`crate::managers::minecraft::modrinth::copy_bounded`]). Returns the bytes
/// read. Streams through a fixed buffer, so memory does not grow with `limit`.
fn hash_bounded<R: std::io::Read>(reader: &mut R, limit: u64) -> anyhow::Result<(u64, [u8; 64])> {
    let mut hasher = Sha512::new();
    let mut buf = [0u8; 64 * 1024];
    let mut total = 0u64;

    loop {
        let n = reader.read(&mut buf)?;
        if n == 0 {
            break;
        }
        total += n as u64;
        if total > limit {
            bail!("Archive entry exceeds the {limit} byte decompressed size limit");
        }
        hasher.update(&buf[..n]);
    }

    Ok((total, hasher.finalize().into()))
}

/// sha512 of the file at `path`, read in chunks. Hashes untracked instance
/// files and checks a downloaded `.mrpack`.
pub(crate) async fn hash_file_sha512(path: &Path) -> anyhow::Result<[u8; 64]> {
    #[cfg(test)]
    hash_count::record(path);
    let mut file = tokio::fs::File::open(path).await?;
    let mut hasher = Sha512::new();

    carbon_scheduler::buffered_digest(&mut file, |chunk| {
        hasher.update(&chunk);
    })
    .await?;

    Ok(hasher.finalize().into())
}

/// [`hash_file_sha512`] calls per path, so tests can count full reads of a
/// pack without seeing each other's files.
#[cfg(test)]
pub(crate) mod hash_count {
    use std::collections::HashMap;
    use std::path::{Path, PathBuf};
    use std::sync::{LazyLock, Mutex};

    static HASHED: LazyLock<Mutex<HashMap<PathBuf, usize>>> = LazyLock::new(Default::default);

    pub(super) fn record(path: &Path) {
        *HASHED.lock().unwrap().entry(path.to_owned()).or_default() += 1;
    }

    /// Hashes of paths under `dir`, per path.
    pub(crate) fn under(dir: &Path) -> HashMap<PathBuf, usize> {
        HASHED
            .lock()
            .unwrap()
            .iter()
            .filter(|(path, _)| path.starts_with(dir))
            .map(|(path, count)| (path.clone(), *count))
            .collect()
    }
}

/// Opens a downloaded `.mrpack`, parses its `modrinth.index.json`, and hashes
/// every `overrides/` and `client-overrides/` entry into a key -> sha512 map.
/// Entry paths get the same zip-slip checks as an install (`enclosed_name`
/// plus [`secure_path_join`]): nothing is written, but no entry may be hashed
/// under a key it chose. [`parse_mrpack_with_budgets`] takes the limits, so
/// tests can pass small ones.
#[cfg(test)]
async fn parse_mrpack(path: &Path) -> anyhow::Result<(ModpackIndex, HashMap<String, [u8; 64]>)> {
    let (index, hashes, _) =
        parse_mrpack_coverage(path, MAX_HASHED_ENTRY_BYTES, MAX_TOTAL_HASHED_BYTES).await?;
    Ok((index, hashes))
}

/// See [`parse_mrpack`]. Every override entry gets the full `entry_budget`
/// on its own (hashing streams, so a shared budget would only drop coverage
/// of the last entries in a large pack). `total_budget` caps the bytes hashed
/// across the archive; entries past it are skipped with a warning.
#[cfg(test)]
async fn parse_mrpack_with_budgets(
    path: &Path,
    entry_budget: u64,
    total_budget: u64,
) -> anyhow::Result<(ModpackIndex, HashMap<String, [u8; 64]>)> {
    let (index, hashes, _) = parse_mrpack_coverage(path, entry_budget, total_budget).await?;
    Ok((index, hashes))
}

pub(super) async fn parse_mrpack_coverage(
    path: &Path,
    entry_budget: u64,
    total_budget: u64,
) -> anyhow::Result<(ModpackIndex, HashMap<String, [u8; 64]>, bool)> {
    let path = path.to_path_buf();

    spawn_blocking(move || {
        let file =
            std::fs::File::open(&path).with_context(|| format!("opening archive {path:?}"))?;
        let mut archive = zip::ZipArchive::new(file).context("reading archive as zip")?;

        let index: ModpackIndex = {
            let index_file = archive
                .by_name("modrinth.index.json")
                .context("archive has no modrinth.index.json")?;
            serde_json::from_reader(index_file).context("parsing modrinth.index.json")?
        };

        let mut override_hashes = HashMap::new();
        let mut total_hashed_bytes: u64 = 0;
        let mut complete = true;

        for layer in ["overrides", "client-overrides"] {
            for i in 0..archive.len() {
                let mut entry = archive.by_index(i)?;

                let Some(enclosed) = entry.enclosed_name() else {
                    continue;
                };

                let stripped = enclosed.strip_prefix(layer);
                let Ok(stripped) = stripped else {
                    continue;
                };

                if entry.is_dir() {
                    continue;
                }
                if is_symlink_mode(entry.unix_mode()) {
                    continue;
                }
                // Same double guard as `prepare_modpack_from_mrpack`. Nothing is joined
                // onto a real path, so any root works.
                if secure_path_join(Path::new("/"), stripped).is_err() {
                    continue;
                }

                let Some(key) = packinfo_key_from_relative(stripped) else {
                    continue;
                };

                // This entry replaces an earlier layer even when its hash cannot be
                // checked, so drop the hash of the shadowed bytes.
                override_hashes.remove(&key);

                // Once the archive-wide total is reached, skip every remaining entry.
                if total_hashed_bytes >= total_budget {
                    complete = false;
                    tracing::warn!(
                        "origin check: skipping override entry {} — archive-wide hashed byte cap \
                     ({total_budget} bytes) already reached",
                        enclosed.display()
                    );
                    continue;
                }

                match hash_bounded(&mut entry, entry_budget) {
                    Ok((copied, hash)) => {
                        total_hashed_bytes += copied;
                        override_hashes.insert(key, hash);
                    }
                    Err(e) => {
                        complete = false;
                        tracing::warn!(
                            "origin check: skipping oversized override entry {}: {e}",
                            enclosed.display()
                        );
                    }
                }
            }
        }

        Ok::<_, anyhow::Error>((index, override_hashes, complete))
    })
    .await
    .context("archive parsing task panicked")?
}
/// Hashes every common and client override for the installed record, unlike
/// the best-effort preview above. All entries share one byte budget, and any
/// error discards the whole inventory.
pub(super) async fn parse_mrpack_inventory(
    path: &Path,
    index_budget: u64,
    override_budget: u64,
) -> anyhow::Result<(ModpackIndex, HashMap<String, [u8; 64]>)> {
    let path = path.to_path_buf();
    spawn_blocking(move || {
        let mut archive = zip::ZipArchive::new(std::fs::File::open(&path)?)?;
        let index = {
            let mut file = archive.by_name("modrinth.index.json")?;
            anyhow::ensure!(file.size() <= index_budget, "Installed MRPack index exceeds its verification budget; keep this instance and import the target version separately");
            let mut remaining = index_budget;
            let mut bytes = Vec::new();
            read_inventory_bytes(&mut file, &mut remaining, |chunk| bytes.extend_from_slice(chunk))?;
            serde_json::from_slice::<ModpackIndex>(&bytes)?
        };
        let mut remaining = override_budget;
        let mut hashes = HashMap::new();
        for layer in ["overrides", "client-overrides"] {
            for i in 0..archive.len() {
                let mut entry = archive.by_index(i)?;
                let Some(enclosed) = entry.enclosed_name() else { continue };
                let Ok(relative) = enclosed.strip_prefix(layer) else { continue };
                if entry.is_dir() || is_symlink_mode(entry.unix_mode()) { continue; }
                if secure_path_join(Path::new("/"), relative).is_err() { continue; }
                let Some(key) = packinfo_key_from_relative(relative) else { continue };
                anyhow::ensure!(entry.size() <= remaining, "Installed MRPack override inventory exceeds its cumulative verification budget; keep this instance and import the target version separately");
                let mut digest = Sha512::new();
                read_inventory_bytes(&mut entry, &mut remaining, |chunk| digest.update(chunk))
                    .with_context(|| format!("Reading required installed override {key}"))?;
                hashes.insert(key, digest.finalize().into());
            }
        }
        Ok((index, hashes))
    }).await.context("installed archive inventory task panicked")?
}

/// Never reads past the remaining shared budget. Running out before the end
/// of the entry is an error, not complete coverage.
fn read_inventory_bytes<R: std::io::Read>(
    reader: &mut R,
    remaining: &mut u64,
    mut consume: impl FnMut(&[u8]),
) -> anyhow::Result<()> {
    let mut buffer = [0u8; 64 * 1024];
    loop {
        anyhow::ensure!(
            *remaining > 0,
            "Installed inventory verification budget exhausted before verified EOF; keep this instance and import the target version separately"
        );
        let limit = (*remaining).min(buffer.len() as u64) as usize;
        let n = reader.read(&mut buffer[..limit])?;
        if n == 0 {
            return Ok(());
        }
        *remaining -= n as u64;
        consume(&buffer[..n]);
    }
}

/// Downloads `file` to `dest` (or reuses a cached copy that matches) through
/// `carbon_net`, not `app.reqwest_client`: that client has a 60 s total
/// timeout, and a `.mrpack` can take longer on a slow connection.
///
/// `carbon_net` checks size and sha512 while downloading and moves the
/// `.part` file to `dest` only once both match, so `Ok` means `dest` matches
/// the declared hash. The caller ([`download_and_match`]) removes `dest`.
async fn download_verified(file: &VersionFile, dest: &Path) -> anyhow::Result<()> {
    let downloadable = carbon_net::Downloadable::new(file.url.clone(), dest)
        .with_checksum(Some(carbon_net::Checksum::Sha512(
            file.hashes.sha512.clone(),
        )))
        .with_size(u64::from(file.size));

    carbon_net::download_multiple(
        &[downloadable],
        carbon_net::DownloadOptions::builder()
            .concurrency(1)
            .build(),
    )
    .await
    .with_context(|| format!("downloading {}", file.url))?;

    Ok(())
}

/// Downloads one version's primary file, parses it, and matches it against
/// `remaining`. The temp file is named after the expected sha512 and is
/// removed on every exit, so only the verdicts outlive the call.
async fn download_and_match(
    temp_root: &Path,
    file: &VersionFile,
    remaining: &HashMap<String, [u8; 64]>,
) -> anyhow::Result<(HashSet<String>, bool)> {
    let expected_sha512 = decode_sha512_hex(&file.hashes.sha512).with_context(|| {
        format!(
            "version file {:?} has an invalid sha512 hash",
            file.filename
        )
    })?;

    let temp_path = temp_root.join(format!(
        "origin-check-{}.mrpack",
        hex::encode(expected_sha512)
    ));

    if let Err(e) = download_verified(file, &temp_path).await {
        let _ = tokio::fs::remove_file(&temp_path).await;
        return Err(e);
    }

    let parsed =
        parse_mrpack_coverage(&temp_path, MAX_HASHED_ENTRY_BYTES, MAX_TOTAL_HASHED_BYTES).await;
    let _ = tokio::fs::remove_file(&temp_path).await;
    let (index, override_hashes, complete) = parsed?;

    Ok((
        match_against_index(remaining, &index, &override_hashes),
        complete,
    ))
}

/// Replaces the instance's `origin_checks` entry with `verdicts` and asks
/// the frontend to read the repair preview again, where the verdicts show
/// (see `super::origin_verdict_for`).
async fn store_and_invalidate(
    app: &Arc<AppInner>,
    instance_id: InstanceId,
    results: OriginResults,
) {
    if let Some(expected) = &results.context {
        let manager = app.instance_manager();
        let instances = manager.instances.read().await;
        let current = instances
            .get(&instance_id)
            .and_then(|i| i.data().ok())
            .and_then(|d| d.config.modpack.as_ref())
            .map(|p| super::PackProofContext::from(&p.modpack));
        if current.as_ref() != Some(expected) {
            return;
        }
    }
    app.instance_manager()
        .origin_checks
        .write()
        .await
        .insert(instance_id, results);

    app.invalidate(
        GET_REPAIR_PREVIEW,
        Some(serde_json::json!({ "instance": instance_id.0 })),
    );
}

/// Background body of [`ManagerRef::check_pack_origin`]. Hashes every
/// untracked file and walks the project's versions, installed one first,
/// until each file has a verdict; unreadable versions are skipped and what
/// stays unmatched is [`OriginVerdict::Unknown`].
async fn run_check_pack_origin(
    app: Arc<AppInner>,
    task: VisualTask,
    instance_id: InstanceId,
    shortpath: String,
    project_id: String,
    current_version_id: String,
) {
    let runtime_path = app.settings_manager().runtime_path.clone();
    let instance_path = runtime_path.get_instances().get_instance_path(&shortpath);
    let instance_root = instance_path.get_root();
    let data_path = instance_path.get_data_path();

    let packinfo = match super::packinfo::Installed::read(&instance_root).await {
        // No record, or a damaged one: nothing to compare against, so nothing
        // counts as untracked.
        Ok(installed) => installed.usable().unwrap_or(super::packinfo::PackInfo {
            files: HashMap::new(),
        }),
        Err(e) => {
            store_and_invalidate(&app, instance_id, OriginResults::default()).await;
            task.fail(e.into()).await;
            return;
        }
    };

    let all_files = super::walk_packinfo_scoped_files(&data_path, &packinfo, None).await;
    let raw_untracked: HashMap<String, PathBuf> = all_files
        .into_iter()
        .filter(|(key, _)| !packinfo.files.contains_key(key.as_str()))
        .collect();

    // Up to 8 hashes at once; order doesn't matter, as every reader goes by
    // key. The futures are collected in a loop first: a closure returning
    // `async move` doesn't type-check under `stream::iter`'s lifetime bound.
    let mut hash_futures = Vec::with_capacity(raw_untracked.len());
    for (key, path) in &raw_untracked {
        hash_futures.push(async move { (key, hash_file_sha512(path).await) });
    }

    let mut untracked: HashMap<String, [u8; 64]> = HashMap::new();
    let mut hash_results = stream::iter(hash_futures).buffer_unordered(8);
    while let Some((key, result)) = hash_results.next().await {
        match result {
            Ok(hash) => {
                untracked.insert(key.clone(), hash);
            }
            Err(e) => {
                tracing::warn!("origin check: failed to hash untracked file {key}: {e:#}");
            }
        }
    }

    let context = super::PackProofContext {
        platform: "modrinth".into(),
        project_id: project_id.clone(),
        version_id: current_version_id.clone(),
    };
    let mut installed_checked = false;
    let mut verdicts: HashMap<String, OriginVerdict> = HashMap::new();

    if !untracked.is_empty() {
        let versions_resp = app
            .modplatforms_manager()
            .modrinth
            .get_project_versions(ProjectVersionsFilters {
                project_id: ProjectID(project_id),
                // Unfiltered: a downgrade's leftovers can come from a version made for
                // another Minecraft version or loader.
                game_versions: None,
                loaders: None,
                offset: None,
                limit: None,
            })
            .await;

        match versions_resp {
            Ok(response) => {
                let mut versions = response.0;
                sort_versions_newest_first(&mut versions);
                // After the sort: the installed version must claim shared files first
                // (see `move_current_version_first`).
                move_current_version_first(&mut versions, &current_version_id);

                let subtask = task.subtask(Translation::InstanceTaskCheckPackOriginVersions);
                task.edit(|data| data.state = TaskState::KnownProgress)
                    .await;
                let total = (versions.len() as u32).max(1);

                let temp_root = runtime_path.get_temp().to_path();
                if let Err(e) = tokio::fs::create_dir_all(&temp_root).await {
                    tracing::warn!("origin check: failed to prepare temp dir: {e:#}");
                }

                let mut remaining = untracked.clone();

                for (i, version) in versions.iter().enumerate() {
                    if remaining.is_empty() {
                        break;
                    }

                    subtask.update_items(i as u32, total);

                    let Some(file) = primary_file(&version.files) else {
                        continue;
                    };

                    match download_and_match(&temp_root, file, &remaining).await {
                        Ok((matched, complete)) => {
                            if version.id == current_version_id {
                                installed_checked = complete;
                            }
                            record_matches(
                                &mut verdicts,
                                &mut remaining,
                                matched,
                                version,
                                &current_version_id,
                            );
                        }
                        Err(e) => {
                            tracing::warn!(
                                "origin check: skipping version {} ({}): {e:#}",
                                version.id,
                                version.name
                            );
                        }
                    }
                }

                subtask.complete_items();
            }
            Err(e) => {
                fill_unmatched_as_unknown(&mut verdicts, untracked.keys().cloned());
                store_and_invalidate(
                    &app,
                    instance_id,
                    OriginResults {
                        verdicts: finalize_origin_verdicts(verdicts, installed_checked),
                        checked_hashes: untracked,
                        context: Some(context),
                    },
                )
                .await;
                task.fail(e.context("fetching modrinth project versions"))
                    .await;
                return;
            }
        }
    }

    fill_unmatched_as_unknown(&mut verdicts, untracked.keys().cloned());
    store_and_invalidate(
        &app,
        instance_id,
        OriginResults {
            verdicts: finalize_origin_verdicts(verdicts, installed_checked),
            checked_hashes: untracked,
            context: Some(context),
        },
    )
    .await;
}

impl ManagerRef<'_, InstanceManager> {
    /// Starts a background [`VisualTask`] that tries to prove, for every
    /// untracked file of `instance_id`, which published version of its Modrinth
    /// pack shipped it (see [`run_check_pack_origin`]). Results land in
    /// [`InstanceManager::origin_checks`], which `origin_verdict_for` reads.
    ///
    /// CurseForge lists no project's versions this way, so a CurseForge pack is
    /// refused before a task is created.
    pub async fn check_pack_origin(self, instance_id: InstanceId) -> anyhow::Result<VisualTaskId> {
        let instances = self.instances.read().await;
        let instance = instances
            .get(&instance_id)
            .ok_or(InvalidInstanceIdError(instance_id))?;
        let data = instance.data()?;

        let Some(modpack_info) = data.config.modpack.clone() else {
            bail!("Instance does not have an associated modpack to check");
        };

        let (project_id, current_version_id) = match modpack_info.modpack {
            Modpack::Modrinth(ModrinthModpack {
                project_id,
                version_id,
            }) => (project_id, version_id),
            Modpack::Curseforge(_) => {
                bail!("pack origin checking is only available for Modrinth packs")
            }
        };

        let shortpath = instance.shortpath.clone();
        let instance_name = data.config.name.clone();
        drop(instances);

        let task = VisualTask::new(Translation::InstanceTaskCheckPackOrigin {
            name: instance_name,
        });
        let task_id = self.app.task_manager().spawn_task(&task).await;

        let app = self.app.clone();
        tokio::spawn(run_check_pack_origin(
            app,
            task,
            instance_id,
            shortpath,
            project_id,
            current_version_id,
        ));

        Ok(task_id)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use carbon_platforms::modrinth::version::{
        Hashes, ModpackIndex, ModrinthFile, ModrinthGame, ModrinthPackDependencies,
    };

    fn sha(byte: u8) -> [u8; 64] {
        [byte; 64]
    }

    fn empty_index() -> ModpackIndex {
        index_with_files(vec![])
    }

    fn index_with_files(files: Vec<(&str, [u8; 64])>) -> ModpackIndex {
        ModpackIndex {
            format_version: 1,
            game: ModrinthGame::Minecraft,
            version_id: "v1".to_string(),
            name: "Test Pack".to_string(),
            summary: None,
            files: files
                .into_iter()
                .map(|(path, sha512)| ModrinthFile {
                    path: path.to_string(),
                    hashes: Hashes {
                        sha512: hex::encode(sha512),
                        sha1: String::new(),
                        others: HashMap::new(),
                    },
                    env: None,
                    downloads: vec![],
                    file_size: 0,
                })
                .collect(),
            dependencies: ModrinthPackDependencies {
                minecraft: None,
                forge: None,
                neoforge: None,
                fabric_loader: None,
                quilt_loader: None,
            },
        }
    }

    #[test]
    fn matches_by_path_and_sha512_via_index_files() {
        let untracked = HashMap::from([("/mods/a.jar".to_string(), sha(1))]);
        let index = index_with_files(vec![("mods/a.jar", sha(1))]);

        let matched = match_against_index(&untracked, &index, &HashMap::new());

        assert_eq!(matched, HashSet::from(["/mods/a.jar".to_string()]));
    }

    #[test]
    fn does_not_match_when_path_matches_but_hash_differs() {
        let untracked = HashMap::from([("/mods/a.jar".to_string(), sha(1))]);
        // Same path, different content (a same-named file from an unrelated source).
        let index = index_with_files(vec![("mods/a.jar", sha(2))]);

        let matched = match_against_index(&untracked, &index, &HashMap::new());

        assert!(
            matched.is_empty(),
            "a path match with a differing hash must never count as proof, got {matched:?}"
        );
    }

    #[test]
    fn matches_via_override_hashes_map() {
        let untracked = HashMap::from([("/config/settings.cfg".to_string(), sha(3))]);
        let override_hashes = HashMap::from([("/config/settings.cfg".to_string(), sha(3))]);

        let matched = match_against_index(&untracked, &empty_index(), &override_hashes);

        assert_eq!(matched, HashSet::from(["/config/settings.cfg".to_string()]));
    }

    #[test]
    fn override_hash_mismatch_does_not_match() {
        let untracked = HashMap::from([("/config/settings.cfg".to_string(), sha(3))]);
        let override_hashes = HashMap::from([("/config/settings.cfg".to_string(), sha(4))]);

        let matched = match_against_index(&untracked, &empty_index(), &override_hashes);

        assert!(matched.is_empty());
    }

    #[test]
    fn empty_untracked_returns_empty_regardless_of_index_or_overrides() {
        let index = index_with_files(vec![("mods/a.jar", sha(1))]);
        let override_hashes = HashMap::from([("/config/settings.cfg".to_string(), sha(3))]);

        let matched = match_against_index(&HashMap::new(), &index, &override_hashes);

        assert!(matched.is_empty());
    }

    #[test]
    fn index_entries_absent_from_untracked_are_ignored() {
        // Index files nobody asked about never appear in the result.
        let untracked = HashMap::from([("/mods/a.jar".to_string(), sha(1))]);
        let index = index_with_files(vec![("mods/a.jar", sha(1)), ("mods/b.jar", sha(9))]);

        let matched = match_against_index(&untracked, &index, &HashMap::new());

        assert_eq!(matched, HashSet::from(["/mods/a.jar".to_string()]));
    }

    #[test]
    fn combines_files_and_override_matches_into_one_union() {
        let untracked = HashMap::from([
            ("/mods/a.jar".to_string(), sha(1)),
            ("/config/settings.cfg".to_string(), sha(3)),
            ("/mods/unmatched.jar".to_string(), sha(5)),
        ]);
        let index = index_with_files(vec![("mods/a.jar", sha(1))]);
        let override_hashes = HashMap::from([("/config/settings.cfg".to_string(), sha(3))]);

        let matched = match_against_index(&untracked, &index, &override_hashes);

        assert_eq!(
            matched,
            HashSet::from([
                "/mods/a.jar".to_string(),
                "/config/settings.cfg".to_string()
            ])
        );
    }

    // Builders for `Version` and `VersionFile`.

    fn test_version(id: &str, date_published: &str, files: Vec<VersionFile>) -> Version {
        Version {
            name: format!("Version {id}"),
            version_number: id.to_string(),
            changelog: None,
            dependencies: vec![],
            game_versions: vec!["1.20.1".to_string()],
            version_type: carbon_platforms::modrinth::version::VersionType::Release,
            loaders: vec!["fabric".to_string()],
            featured: false,
            status: None,
            requested_status: None,
            id: id.to_string(),
            project_id: "test-project".to_string(),
            author_id: "test-author".to_string(),
            date_published: date_published
                .parse()
                .expect("test fixture must be a valid RFC3339 timestamp"),
            downloads: 0,
            files,
        }
    }

    fn test_file(filename: &str, primary: bool) -> VersionFile {
        VersionFile {
            hashes: Hashes {
                sha512: "0".repeat(128),
                sha1: String::new(),
                others: HashMap::new(),
            },
            url: format!("https://example.invalid/{filename}"),
            filename: filename.to_string(),
            primary,
            size: 0,
            file_type: None,
        }
    }

    // record_matches

    #[test]
    fn record_matches_assigns_current_version_verdict_when_version_is_current() {
        let mut verdicts = HashMap::new();
        let mut remaining = HashMap::from([
            ("/mods/a.jar".to_string(), sha(1)),
            ("/mods/b.jar".to_string(), sha(2)),
        ]);
        let version = test_version("cur", "2024-01-01T00:00:00Z", vec![]);
        let matched = HashSet::from(["/mods/a.jar".to_string()]);

        record_matches(&mut verdicts, &mut remaining, matched, &version, "cur");

        assert_eq!(
            verdicts.get("/mods/a.jar"),
            Some(&OriginVerdict::CurrentVersion)
        );
        assert!(
            !remaining.contains_key("/mods/a.jar"),
            "a matched path must be removed from `remaining`"
        );
        assert!(
            remaining.contains_key("/mods/b.jar"),
            "an unmatched path must stay in `remaining`"
        );
    }

    #[test]
    fn record_matches_assigns_shipped_in_verdict_for_a_non_current_version() {
        let mut verdicts = HashMap::new();
        let mut remaining = HashMap::from([("/mods/a.jar".to_string(), sha(1))]);
        let version = test_version("old-version", "2023-01-01T00:00:00Z", vec![]);
        let matched = HashSet::from(["/mods/a.jar".to_string()]);

        record_matches(&mut verdicts, &mut remaining, matched, &version, "cur");

        assert_eq!(
            verdicts.get("/mods/a.jar"),
            Some(&OriginVerdict::ShippedIn {
                version_id: "old-version".to_string(),
                version_name: "Version old-version".to_string(),
            })
        );
    }

    #[test]
    fn record_matches_never_overwrites_an_existing_verdict() {
        let mut verdicts =
            HashMap::from([("/mods/a.jar".to_string(), OriginVerdict::CurrentVersion)]);
        let mut remaining = HashMap::new();
        let version = test_version("old-version", "2023-01-01T00:00:00Z", vec![]);
        let matched = HashSet::from(["/mods/a.jar".to_string()]);

        record_matches(&mut verdicts, &mut remaining, matched, &version, "cur");

        assert_eq!(
            verdicts.get("/mods/a.jar"),
            Some(&OriginVerdict::CurrentVersion)
        );
    }

    // fill_unmatched_as_unknown

    #[test]
    fn fill_unmatched_as_unknown_only_fills_missing_keys() {
        let mut verdicts =
            HashMap::from([("/mods/a.jar".to_string(), OriginVerdict::CurrentVersion)]);

        fill_unmatched_as_unknown(
            &mut verdicts,
            ["/mods/a.jar".to_string(), "/mods/b.jar".to_string()].into_iter(),
        );

        assert_eq!(
            verdicts.get("/mods/a.jar"),
            Some(&OriginVerdict::CurrentVersion),
            "an existing verdict must never be overwritten"
        );
        assert_eq!(verdicts.get("/mods/b.jar"), Some(&OriginVerdict::Unknown));
    }

    // primary_file

    #[test]
    fn primary_file_prefers_the_flagged_entry() {
        let files = vec![test_file("a.jar", false), test_file("b.jar", true)];
        assert_eq!(
            primary_file(&files).map(|f| f.filename.as_str()),
            Some("b.jar")
        );
    }

    #[test]
    fn primary_file_falls_back_to_the_first_entry_when_none_is_flagged() {
        let files = vec![test_file("a.jar", false), test_file("b.jar", false)];
        assert_eq!(
            primary_file(&files).map(|f| f.filename.as_str()),
            Some("a.jar")
        );
    }

    #[test]
    fn primary_file_is_none_for_an_empty_file_list() {
        assert!(primary_file(&[]).is_none());
    }

    // sort_versions_newest_first

    #[test]
    fn sorts_versions_newest_first_even_when_input_is_out_of_order() {
        let mut versions = vec![
            test_version("old", "2024-01-01T00:00:00Z", vec![]),
            test_version("newest", "2024-06-01T00:00:00Z", vec![]),
            test_version("middle", "2024-03-01T00:00:00Z", vec![]),
        ];

        sort_versions_newest_first(&mut versions);

        assert_eq!(
            versions.iter().map(|v| v.id.as_str()).collect::<Vec<_>>(),
            vec!["newest", "middle", "old"]
        );
    }

    #[test]
    fn sort_versions_newest_first_is_a_no_op_on_an_already_sorted_list() {
        let mut versions = vec![
            test_version("newest", "2024-06-01T00:00:00Z", vec![]),
            test_version("old", "2024-01-01T00:00:00Z", vec![]),
        ];

        sort_versions_newest_first(&mut versions);

        assert_eq!(
            versions.iter().map(|v| v.id.as_str()).collect::<Vec<_>>(),
            vec!["newest", "old"]
        );
    }

    // move_current_version_first

    #[test]
    fn move_current_version_first_pulls_it_from_the_middle_to_the_front() {
        let mut versions = vec![
            test_version("newest", "2024-06-01T00:00:00Z", vec![]),
            test_version("current", "2024-03-01T00:00:00Z", vec![]),
            test_version("old", "2024-01-01T00:00:00Z", vec![]),
        ];

        move_current_version_first(&mut versions, "current");

        assert_eq!(
            versions.iter().map(|v| v.id.as_str()).collect::<Vec<_>>(),
            vec!["current", "newest", "old"],
            "the current version must jump to the front; every other entry \
             keeps its existing (newest-first) relative order behind it"
        );
    }

    #[test]
    fn move_current_version_first_is_a_no_op_when_already_first() {
        let mut versions = vec![
            test_version("current", "2024-06-01T00:00:00Z", vec![]),
            test_version("old", "2024-01-01T00:00:00Z", vec![]),
        ];

        move_current_version_first(&mut versions, "current");

        assert_eq!(
            versions.iter().map(|v| v.id.as_str()).collect::<Vec<_>>(),
            vec!["current", "old"]
        );
    }

    #[test]
    fn move_current_version_first_leaves_order_untouched_when_current_is_absent() {
        // The installed version is no longer published: the list stays as sorted.
        let mut versions = vec![
            test_version("newest", "2024-06-01T00:00:00Z", vec![]),
            test_version("old", "2024-01-01T00:00:00Z", vec![]),
        ];

        move_current_version_first(&mut versions, "does-not-exist");

        assert_eq!(
            versions.iter().map(|v| v.id.as_str()).collect::<Vec<_>>(),
            vec!["newest", "old"]
        );
    }

    // Verdict precedence when versions overlap: runs the claim loop of
    // `run_check_pack_origin` with hand-built indexes instead of downloads.

    #[test]
    fn current_version_claims_a_file_a_newer_version_also_ships_unchanged() {
        let untracked = HashMap::from([("/mods/common.jar".to_string(), sha(1))]);

        let mut versions = vec![
            test_version("newer", "2024-06-01T00:00:00Z", vec![]),
            test_version("current", "2024-01-01T00:00:00Z", vec![]),
        ];
        sort_versions_newest_first(&mut versions);
        move_current_version_first(&mut versions, "current");
        assert_eq!(
            versions[0].id, "current",
            "sanity: the fix must put the installed version first, not the newer one"
        );

        // Both versions ship the same file at the same path with the same bytes.
        let shared_index = index_with_files(vec![("mods/common.jar", sha(1))]);

        let mut verdicts = HashMap::new();
        let mut remaining = untracked.clone();

        for version in &versions {
            if remaining.is_empty() {
                break;
            }
            let matched = match_against_index(&remaining, &shared_index, &HashMap::new());
            record_matches(&mut verdicts, &mut remaining, matched, version, "current");
        }

        assert_eq!(
            verdicts.get("/mods/common.jar"),
            Some(&OriginVerdict::CurrentVersion),
            "the currently-installed version must win the claim over a newer \
             version shipping the identical file — losing this claim mislabels \
             a file the current install may still need as safe-to-delete \
             leftover cruft from another version, got {verdicts:?}"
        );
    }

    #[test]
    fn newest_first_alone_without_reordering_loses_the_claim_to_a_newer_version() {
        // The same setup without `move_current_version_first`: the newer version
        // takes the file.
        let untracked = HashMap::from([("/mods/common.jar".to_string(), sha(1))]);

        let mut versions = vec![
            test_version("newer", "2024-06-01T00:00:00Z", vec![]),
            test_version("current", "2024-01-01T00:00:00Z", vec![]),
        ];
        sort_versions_newest_first(&mut versions);
        // No `move_current_version_first` call here.

        let shared_index = index_with_files(vec![("mods/common.jar", sha(1))]);

        let mut verdicts = HashMap::new();
        let mut remaining = untracked.clone();

        for version in &versions {
            if remaining.is_empty() {
                break;
            }
            let matched = match_against_index(&remaining, &shared_index, &HashMap::new());
            record_matches(&mut verdicts, &mut remaining, matched, version, "current");
        }

        assert_eq!(
            verdicts.get("/mods/common.jar"),
            Some(&OriginVerdict::ShippedIn {
                version_id: "newer".to_string(),
                version_name: "Version newer".to_string(),
            }),
            "documents the pre-fix bug: plain newest-first order lets the \
             newer version win the claim race"
        );
    }

    // decode_sha512_hex

    #[test]
    fn decode_sha512_hex_round_trips_a_valid_hash() {
        let bytes = sha(7);
        let encoded = hex::encode(bytes);
        assert_eq!(decode_sha512_hex(&encoded).unwrap(), bytes);
    }

    #[test]
    fn decode_sha512_hex_rejects_a_too_short_string() {
        assert!(decode_sha512_hex("abcd").is_err());
    }

    #[test]
    fn decode_sha512_hex_rejects_non_hex_characters() {
        assert!(decode_sha512_hex(&"z".repeat(128)).is_err());
    }

    // packinfo_key_from_relative

    #[test]
    fn packinfo_key_from_relative_builds_a_leading_slash_key() {
        assert_eq!(
            packinfo_key_from_relative(Path::new("mods/x.jar")),
            Some("/mods/x.jar".to_string())
        );
    }

    #[test]
    fn packinfo_key_from_relative_handles_a_single_segment() {
        assert_eq!(
            packinfo_key_from_relative(Path::new("options.txt")),
            Some("/options.txt".to_string())
        );
    }

    #[test]
    fn packinfo_key_from_relative_rejects_an_empty_path() {
        assert_eq!(packinfo_key_from_relative(Path::new("")), None);
    }

    #[test]
    fn packinfo_key_from_relative_rejects_a_parent_dir_component() {
        // The caller never passes a `..` (secure_path_join rejects it), but this
        // refuses one too.
        assert_eq!(packinfo_key_from_relative(Path::new("../etc/passwd")), None);
    }

    // hash_bounded

    #[test]
    fn hash_bounded_hashes_data_within_the_limit() {
        let data = b"hello world";
        let (n, hash) = hash_bounded(&mut &data[..], 1024).unwrap();
        assert_eq!(n, data.len() as u64);
        assert_eq!(hash.as_slice(), Sha512::digest(data).as_slice());
    }

    #[test]
    fn hash_bounded_rejects_data_over_the_limit() {
        let data = vec![0u8; 1024];
        assert!(hash_bounded(&mut &data[..], 100).is_err());
    }

    #[test]
    fn hash_bounded_accepts_data_exactly_at_the_limit() {
        let data = vec![0u8; 100];
        let (n, hash) = hash_bounded(&mut &data[..], 100).unwrap();
        assert_eq!(n, 100);
        assert_eq!(hash.as_slice(), Sha512::digest(&data).as_slice());
    }

    // hash_file_sha512

    #[tokio::test]
    async fn hash_file_sha512_matches_a_known_digest() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a.txt");
        std::fs::write(&path, b"hello").unwrap();

        let hash = hash_file_sha512(&path).await.unwrap();

        assert_eq!(hash.as_slice(), Sha512::digest(b"hello").as_slice());
    }

    #[tokio::test]
    async fn hash_file_sha512_errors_on_a_missing_file() {
        let dir = tempfile::tempdir().unwrap();
        assert!(
            hash_file_sha512(&dir.path().join("missing.txt"))
                .await
                .is_err()
        );
    }

    // parse_mrpack

    #[tokio::test]
    async fn parse_mrpack_extracts_index_and_hashes_overrides_and_client_overrides() {
        use std::io::Write as _;

        let dir = tempfile::tempdir().unwrap();
        let archive_path = dir.path().join("test.mrpack");

        {
            let file = std::fs::File::create(&archive_path).unwrap();
            let mut zip = zip::ZipWriter::new(file);

            zip.start_file(
                "modrinth.index.json",
                zip::write::FileOptions::<()>::default(),
            )
            .unwrap();
            zip.write_all(
                br#"{"formatVersion":1,"game":"minecraft","versionId":"v1","name":"Test","files":[],"dependencies":{}}"#,
            )
            .unwrap();

            zip.start_file(
                "overrides/config/settings.cfg",
                zip::write::FileOptions::<()>::default(),
            )
            .unwrap();
            zip.write_all(b"override-bytes").unwrap();

            zip.start_file(
                "client-overrides/mods/extra.jar",
                zip::write::FileOptions::<()>::default(),
            )
            .unwrap();
            zip.write_all(b"client-override-bytes").unwrap();

            // A non-overrides entry must never be hashed as one.
            zip.start_file("README.md", zip::write::FileOptions::<()>::default())
                .unwrap();
            zip.write_all(b"readme").unwrap();

            zip.finish().unwrap();
        }

        let (index, override_hashes) = parse_mrpack(&archive_path).await.unwrap();

        assert_eq!(index.name, "Test");
        assert_eq!(
            override_hashes
                .get("/config/settings.cfg")
                .map(|h| h.as_slice()),
            Some(Sha512::digest(b"override-bytes").as_slice())
        );
        assert_eq!(
            override_hashes.get("/mods/extra.jar").map(|h| h.as_slice()),
            Some(Sha512::digest(b"client-override-bytes").as_slice())
        );
        assert_eq!(
            override_hashes.len(),
            2,
            "only the two overrides/client-overrides entries may be hashed, got {override_hashes:?}"
        );
    }

    #[tokio::test]
    async fn parse_mrpack_errors_on_a_non_zip_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("not-a-zip.mrpack");
        std::fs::write(&path, b"not a zip archive").unwrap();

        assert!(parse_mrpack(&path).await.is_err());
    }

    #[tokio::test]
    async fn parse_mrpack_gives_every_override_entry_its_own_full_budget() {
        // Three entries, each under the entry budget and together well past it:
        // each one is hashed. `total_budget` is large here; the archive cap has its
        // own test below.
        use std::io::Write as _;

        const ENTRY_BUDGET: u64 = 1000;
        let entry_data = vec![0xABu8; 700];

        let dir = tempfile::tempdir().unwrap();
        let archive_path = dir.path().join("multi-overrides.mrpack");

        {
            let file = std::fs::File::create(&archive_path).unwrap();
            let mut zip = zip::ZipWriter::new(file);

            zip.start_file(
                "modrinth.index.json",
                zip::write::FileOptions::<()>::default(),
            )
            .unwrap();
            zip.write_all(
                br#"{"formatVersion":1,"game":"minecraft","versionId":"v1","name":"Test","files":[],"dependencies":{}}"#,
            )
            .unwrap();

            for name in ["a.bin", "b.bin", "c.bin"] {
                zip.start_file(
                    format!("overrides/{name}"),
                    zip::write::FileOptions::<()>::default(),
                )
                .unwrap();
                zip.write_all(&entry_data).unwrap();
            }

            zip.finish().unwrap();
        }

        let (_index, override_hashes) =
            parse_mrpack_with_budgets(&archive_path, ENTRY_BUDGET, u64::MAX)
                .await
                .unwrap();

        let expected_hash = Sha512::digest(&entry_data);
        for name in ["a.bin", "b.bin", "c.bin"] {
            let key = format!("/{name}");
            assert_eq!(
                override_hashes.get(&key).map(|h| h.as_slice()),
                Some(expected_hash.as_slice()),
                "entry {key} must be hashed on its own {ENTRY_BUDGET}-byte budget, got {:?}",
                override_hashes.keys().collect::<Vec<_>>()
            );
        }
        assert_eq!(
            override_hashes.len(),
            3,
            "all three entries must be hashed, none skipped as oversized due to a shared budget"
        );
    }

    #[tokio::test]
    async fn parse_mrpack_stops_hashing_once_the_aggregate_cap_is_reached() {
        // Three entries, each within `ENTRY_BUDGET`, with `TOTAL_BUDGET` for the
        // first two: the third is skipped, not rejected as oversized.
        use std::io::Write as _;

        const ENTRY_BUDGET: u64 = 1000;
        const TOTAL_BUDGET: u64 = 800; // room for exactly two 400-byte entries
        let entry_data = vec![0xCDu8; 400];

        let dir = tempfile::tempdir().unwrap();
        let archive_path = dir.path().join("aggregate-cap.mrpack");

        {
            let file = std::fs::File::create(&archive_path).unwrap();
            let mut zip = zip::ZipWriter::new(file);

            zip.start_file(
                "modrinth.index.json",
                zip::write::FileOptions::<()>::default(),
            )
            .unwrap();
            zip.write_all(
                br#"{"formatVersion":1,"game":"minecraft","versionId":"v1","name":"Test","files":[],"dependencies":{}}"#,
            )
            .unwrap();

            // Entries are read in the order written, so "c.bin" is the one past the
            // budget.
            for name in ["a.bin", "b.bin", "c.bin"] {
                zip.start_file(
                    format!("overrides/{name}"),
                    zip::write::FileOptions::<()>::default(),
                )
                .unwrap();
                zip.write_all(&entry_data).unwrap();
            }

            zip.finish().unwrap();
        }

        let (_index, override_hashes, complete) =
            parse_mrpack_coverage(&archive_path, ENTRY_BUDGET, TOTAL_BUDGET)
                .await
                .unwrap();
        assert!(
            !complete,
            "skipped override coverage cannot prove installed absence"
        );

        let expected_hash = Sha512::digest(&entry_data);
        for name in ["a.bin", "b.bin"] {
            let key = format!("/{name}");
            assert_eq!(
                override_hashes.get(&key).map(|h| h.as_slice()),
                Some(expected_hash.as_slice()),
                "entries within the aggregate cap must still be hashed, got {:?}",
                override_hashes.keys().collect::<Vec<_>>()
            );
        }
        assert!(
            !override_hashes.contains_key("/c.bin"),
            "an entry beyond the aggregate cap must be skipped, not hashed, got {:?}",
            override_hashes.keys().collect::<Vec<_>>()
        );
        assert_eq!(
            override_hashes.len(),
            2,
            "exactly the two entries within the aggregate cap must be hashed"
        );
    }
    #[test]
    fn failed_installed_check_cannot_prove_staleness() {
        let mut verdicts = HashMap::new();
        let mut remaining = HashMap::from([("/config/retired.cfg".to_string(), sha(1))]);
        let older = test_version("older", "2023-01-01T00:00:00Z", vec![]);
        record_matches(
            &mut verdicts,
            &mut remaining,
            ["/config/retired.cfg".into()].into_iter().collect(),
            &older,
            "installed",
        );
        let results = finalize_origin_verdicts(verdicts, false);
        assert!(!matches!(
            results.get("/config/retired.cfg"),
            Some(OriginVerdict::ShippedIn { .. })
        ));
    }
}

#[cfg(test)]
mod effective_origin_tests {
    use super::*;
    use std::io::Write;
    #[tokio::test]
    async fn effective_origin_ignores_archive_order_and_invalidates_shadowed_hash() {
        for reverse in [false, true] {
            for (entry_budget, total_budget) in [(100, 100), (4, 100), (100, 3)] {
                let dir = tempfile::tempdir().unwrap();
                let path = dir.path().join("pack.mrpack");
                let mut zip = zip::ZipWriter::new(std::fs::File::create(&path).unwrap());
                let opts = zip::write::FileOptions::<()>::default();
                zip.start_file("modrinth.index.json", opts).unwrap();
                zip.write_all(br#"{"formatVersion":1,"game":"minecraft","versionId":"v1","name":"Test","files":[],"dependencies":{}}"#).unwrap();
                let mut entries = vec![
                    ("overrides/keep", "a"),
                    ("overrides/shared", "bb"),
                    ("client-overrides/shared", "client"),
                ];
                if reverse {
                    entries.reverse();
                }
                for (name, bytes) in entries {
                    zip.start_file(name, opts).unwrap();
                    zip.write_all(bytes.as_bytes()).unwrap();
                }
                zip.finish().unwrap();
                let (index, hashes, complete) =
                    parse_mrpack_coverage(&path, entry_budget, total_budget)
                        .await
                        .unwrap();
                if entry_budget == 100 && total_budget == 100 {
                    assert!(complete);
                    assert_eq!(
                        hashes["/shared"].as_slice(),
                        Sha512::digest(b"client").as_slice(),
                        "client wins even in reversed enumeration"
                    );
                } else {
                    assert!(!complete);
                    assert!(
                        !hashes.contains_key("/shared"),
                        "unhashed winning client must invalidate common evidence"
                    );
                }
                // Other checked content is still kept when coverage is incomplete.
                assert!(hashes.contains_key("/keep"));
                let old = HashMap::from([
                    ("/shared".to_owned(), Sha512::digest(b"bb").into()),
                    ("/keep".to_owned(), Sha512::digest(b"a").into()),
                ]);
                assert_eq!(
                    match_against_index(&old, &index, &hashes),
                    HashSet::from(["/keep".to_owned()])
                );
                if complete {
                    let current =
                        HashMap::from([("/shared".to_owned(), Sha512::digest(b"client").into())]);
                    assert!(match_against_index(&current, &index, &hashes).contains("/shared"));
                }
            }
        }
    }
}

#[cfg(test)]
mod read_failure {
    use super::*;
    use std::io::{Seek, SeekFrom, Write};
    #[tokio::test]
    async fn client_crc_failure_removes_shadowed_origin_evidence() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pack.mrpack");
        let mut zip = zip::ZipWriter::new(std::fs::File::create(&path).unwrap());
        let opts = zip::write::FileOptions::<()>::default()
            .compression_method(zip::CompressionMethod::Stored);
        zip.start_file("modrinth.index.json", opts).unwrap();
        zip.write_all(br#"{"formatVersion":1,"game":"minecraft","versionId":"v1","name":"Test","files":[],"dependencies":{}}"#).unwrap();
        for (name, bytes) in [
            ("overrides/keep", "keep"),
            ("overrides/shared", "common"),
            ("client-overrides/shared", "client"),
        ] {
            zip.start_file(name, opts).unwrap();
            zip.write_all(bytes.as_bytes()).unwrap();
        }
        zip.finish().unwrap();
        let offset = zip::ZipArchive::new(std::fs::File::open(&path).unwrap())
            .unwrap()
            .by_name("client-overrides/shared")
            .unwrap()
            .data_start()
            .expect("test ZIP entry has a data offset");
        let mut file = std::fs::OpenOptions::new().write(true).open(&path).unwrap();
        file.seek(SeekFrom::Start(offset)).unwrap();
        file.write_all(b"b").unwrap();
        drop(file);
        let (index, hashes, complete) = parse_mrpack_coverage(&path, 100, 100).await.unwrap();
        assert!(!complete);
        assert!(!hashes.contains_key("/shared"));
        let untracked = HashMap::from([
            ("/keep".to_owned(), Sha512::digest(b"keep").into()),
            ("/shared".to_owned(), Sha512::digest(b"common").into()),
        ]);
        assert_eq!(
            match_against_index(&untracked, &index, &hashes),
            HashSet::from(["/keep".to_owned()])
        );
    }
}

#[cfg(test)]
mod budget_controls {
    use super::*;
    #[test]
    fn required_reader_never_overshoots_or_resets_shared_work() {
        let mut remaining = 10;
        let mut first = std::io::Cursor::new(b"123456".to_vec());
        read_inventory_bytes(&mut first, &mut remaining, |_| {}).unwrap();
        assert_eq!(remaining, 4);
        let mut second = std::io::Cursor::new(b"123456789".to_vec());
        assert!(read_inventory_bytes(&mut second, &mut remaining, |_| {}).is_err());
        assert_eq!(remaining, 0);
        assert_eq!(
            second.position(),
            4,
            "do not spend even a buffer past the shared remainder"
        );
        let mut equality = std::io::Cursor::new(b"1234".to_vec());
        let mut equality_budget = 4;
        assert!(read_inventory_bytes(&mut equality, &mut equality_budget, |_| {}).is_err());
        assert_eq!(equality.position(), 4);
        let mut complete = std::io::Cursor::new(b"1234".to_vec());
        let mut enough = 5;
        read_inventory_bytes(&mut complete, &mut enough, |_| {}).unwrap();
        assert_eq!(enough, 1);
    }
}
