use crate::{
    api::translation::Translation,
    domain::{
        instance::{
            ExportEntry, InstanceId,
            info::{GameVersion, InstanceIcon, ModLoaderType, Modpack},
        },
        vtask::VisualTaskId,
    },
    managers::{
        AppInner,
        instance::{InstanceType, InvalidInstanceIdError, export::ZipMode},
        runtime_lifecycle::{ActivityPolicy, spawn_retained},
        vtask::{TaskState, VisualTask},
    },
};
use anyhow::anyhow;
use carbon_platforms::gdlauncher::manifest::schema::v1::{
    FileHashes, GameDependencies, Manifest, ModloaderDependency, ModloaderType, ModpackSource,
    PackFile, PlatformFile,
};
use carbon_repos::repos::mod_file_cache as mfcdb;
use chrono::Utc;
use std::{collections::HashMap, fs::File, io::Write, path::Path, path::PathBuf, sync::Arc};
use tokio::sync::watch;
use tokio_util::sync::CancellationToken;
use tracing::trace;

/// Export an instance to the GDLPack format (.gdlpack)
///
/// The GDLPack format is a minimal, hash-based modpack distribution format that:
/// - Uses hashes to resolve mods from CurseForge and Modrinth at import time
/// - Keeps other addons in overrides with their original destinations
/// - Embeds icon for offline display
/// - Supports optional files and overrides
///
/// `cancel_token` and `archive_limit` stop the archive at its next write once
/// the token is cancelled or the archive would grow past the limit; the
/// latter fails the task with an [`super::InstanceTooLargeError`].
pub async fn export_gdlauncher(
    app: Arc<AppInner>,
    instance_id: InstanceId,
    save_path: PathBuf,
    self_contained_addons_bundling: bool,
    mut filter: ExportEntry,
    pack_version: Option<String>,
    cancel_token: Option<CancellationToken>,
    archive_limit: Option<u64>,
) -> anyhow::Result<VisualTaskId> {
    let instance_manager = app.instance_manager();
    let instances = instance_manager.instances.read().await;
    let instance = instances
        .get(&instance_id)
        .ok_or(InvalidInstanceIdError(instance_id))?;

    let instance_path = app
        .settings_manager()
        .runtime_path
        .get_instances()
        .get_instance_path(&instance.shortpath);

    let basepath = instance_path.get_data_path();

    // Instance root is where icons are stored (not inside /instance/ subdirectory)
    let instance_root = app
        .settings_manager()
        .runtime_path
        .get_instances()
        .to_path()
        .join(&instance.shortpath);

    let InstanceType::Valid(data) = &instance.type_ else {
        return Err(anyhow!("Instance {instance_id} is not in a valid state"));
    };

    let config = data.config.clone();
    let instance_icon = config.icon.clone();
    let modpack_info = config.modpack.clone();

    drop(instances);

    // Read icon data if present (before spawn_blocking)
    // Icons are stored at instance root, not inside the /instance/ data directory
    let icon_data: Option<(Vec<u8>, String)> = match &instance_icon {
        InstanceIcon::RelativePath(icon_path) => {
            let icon_full_path = instance_root.join(icon_path);
            if icon_full_path.exists() {
                let ext = Path::new(icon_path)
                    .extension()
                    .and_then(|e| e.to_str())
                    .unwrap_or("png")
                    .to_string();
                match std::fs::read(&icon_full_path) {
                    Ok(data) => Some((data, ext)),
                    Err(e) => {
                        tracing::warn!("Failed to read instance icon: {}", e);
                        None
                    }
                }
            } else {
                None
            }
        }
        InstanceIcon::Default => None,
    };

    let Some(version) = config.game_configuration.version else {
        return Err(anyhow!(
            "Instance {instance_id}'s game version is not known so it cannot be exported"
        ));
    };

    let GameVersion::Standard(version) = version else {
        return Err(anyhow!(
            "Instance {instance_id} has a custom game version file so it cannot be exported"
        ));
    };

    // A quit, a data folder move and Clean Up Cache wait for the export
    // and name it, rather than move or empty folders it still reads.
    let activity = app
        .runtime_lifecycle
        .admit_owned("instance export", ActivityPolicy::CoreWork)?;
    let vtask = VisualTask::new(Translation::InstanceExport);
    let vtask_id = app.task_manager().spawn_task(&vtask).await;

    spawn_retained(activity, move |_| {
        Box::pin(async move {
            let try_result: anyhow::Result<_> = async {
            let mut pack_files: Vec<PackFile> = Vec::new();
            let mut linked_files = Vec::new();

            let t_calc_size = vtask.subtask(Translation::InstanceExportCalculateSize);
            t_calc_size.set_weight(0.0);
            let t_create_bundle = vtask.subtask(Translation::InstanceExportCreatingBundle);

            // Collect tracked addon files from ModFileCache
            if !self_contained_addons_bundling {
                // Show indeterminate spinner while caching metadata
                t_create_bundle.start_opaque();
                vtask
                    .edit(|data| data.state = TaskState::Indeterminate)
                    .await;
                // V1 platform links have no destination: imports resolve them into
                // mods. Other addon kinds must retain their paths in overrides.
                for addon_folder in &["mods"] {
                    let folder_filter = filter.0.get_mut(*addon_folder);
                    if let Some(folder_filter) = folder_filter {
                        // Build filter if not specified
                        if folder_filter.is_none() {
                            let mut entries = HashMap::new();
                            let folder_path = basepath.join(addon_folder);
                            if let Ok(mut dir) = tokio::fs::read_dir(&folder_path).await {
                                while let Some(next) = dir.next_entry().await? {
                                    let name = next.file_name();
                                    let Some(name) = name.to_str() else {
                                        continue;
                                    };
                                    entries.insert(name.to_string(), None);
                                }
                            }
                            *folder_filter = Some(ExportEntry(entries));
                        }

                        let folder_filter = folder_filter.as_mut().map(|v| &mut v.0).unwrap();

                        // Ensure cache is up to date, re-reading every mod
                        // so a same-size replacement is never linked.
                        app.meta_cache_manager()
                            .override_caching_verified_and_wait(
                                crate::managers::metadata::cache::CacheEntityId::Instance(
                                    instance_id,
                                ),
                                crate::managers::metadata::cache::VerifyScope::MODS,
                                true,
                                false,
                            )
                            .await?;

                        // Query ModFileCache for tracked files
                        let instance_id_val = *instance_id;
                        let cached_files =
                            mfcdb::get_instance_gdl_export_files(&app.db, instance_id_val).await?;

                        for row in cached_files {
                            let folder = match row.addon_type.as_str() {
                                "mods" => "mods",
                                "resourcepacks" => "resourcepacks",
                                "shaders" => "shaderpacks",
                                _ => continue,
                            };
                            if folder != *addon_folder || !row.enabled {
                                continue;
                            }
                            // Check if in filter
                            if !folder_filter.contains_key(&row.filename) {
                                continue;
                            }

                            // Check if file has platform data in cache - if yes, it's resolvable
                            // This avoids making network calls for every file during export
                            let can_resolve =
                                row.cf_project_id.is_some() || row.mr_project_id.is_some();

                            // Build hashes from metadata
                            let hashes = FileHashes {
                                sha512: hex::encode(&row.sha512),
                                sha1: hex::encode(&row.sha1),
                                murmur2: row.murmur2 as u32,
                            };

                            if can_resolve {
                                let path = basepath.join(folder).join(&row.filename);
                                super::verify_linked_mod(
                                    &path,
                                    &row.sha512,
                                    row.file_stamp.as_deref(),
                                )
                                .await?;
                                linked_files.push((path, row.sha512));
                                // Remove from filter so it's NOT bundled in overrides
                                folder_filter.remove(&row.filename);
                                pack_files.push(PackFile::Platform(PlatformFile { hashes }));
                            }
                            // Non-resolvable files remain in filter and get bundled in overrides
                        }
                    }
                }
            }

            t_calc_size.start_opaque();

            let mut file_count = 0;
            let mut total_bytes = 0u64;
            super::zip_excluding(
                ZipMode::<File, ()>::Count(&mut file_count, &mut total_bytes),
                &basepath,
                "overrides",
                &filter,
            )?;

            t_calc_size.complete_opaque();

            // Switch to known progress for the zip phase
            t_create_bundle.complete_opaque();
            vtask
                .edit(|data| data.state = TaskState::KnownProgress)
                .await;
            // Guard against 0/0 NaN when all files were removed from filter
            // (e.g., all mods are platform-resolvable)
            t_create_bundle.update_items(0, file_count.max(1));

            let instance_name = config.name.clone();

            // Build modloader dependencies
            let modloaders: Vec<ModloaderDependency> = version
                .modloaders
                .iter()
                .map(|ml| ModloaderDependency {
                    type_: match ml.type_ {
                        ModLoaderType::Forge => ModloaderType::Forge,
                        ModLoaderType::Neoforge => ModloaderType::Neoforge,
                        ModLoaderType::Fabric => ModloaderType::Fabric,
                        ModLoaderType::Quilt => ModloaderType::Quilt,
                    },
                    version: ml.version.clone(),
                    primary: true, // First modloader is primary
                })
                .collect();

            // Build source reference from modpack info if available
            let source = modpack_info.map(|info| match info.modpack {
                Modpack::Curseforge(cf) => ModpackSource::Curseforge {
                    project_id: cf.project_id,
                    file_id: cf.file_id,
                    name: None,
                    url: None,
                },
                Modpack::Modrinth(mr) => ModpackSource::Modrinth {
                    project_id: mr.project_id,
                    version_id: mr.version_id,
                    name: None,
                    url: None,
                },
            });

            // Prepare icon path
            let icon_archive_path = icon_data
                .as_ref()
                .map(|(_, ext)| format!(".gdl/icon.{}", ext));

            let manifest = Manifest {
                format_version: 1,
                name: instance_name,
                version: pack_version,
                summary: None,
                author: None,
                created_at: Utc::now(),
                icon: icon_archive_path.clone(),
                dependencies: GameDependencies {
                    minecraft: version.release.clone(),
                    modloaders,
                },
                entries: pack_files,
                overrides: "overrides".to_string(),
                server_overrides: None,
                client_overrides: None,
                source,
            };

            let tmpfile = app
                .settings_manager()
                .runtime_path
                .get_temp()
                .maketmpfile()
                .await?;

            let send_path = tmpfile.to_path_buf();
            let (notify_tx, mut notify_rx) = watch::channel::<(u64, u64)>((0, 0));
            let archive_cancel = cancel_token.clone();

            let mut ziptask = tokio::task::spawn_blocking(move || {
                let (sink, stopped) = super::ArchiveSink::new(
                    File::create(&send_path)?,
                    archive_limit,
                    archive_cancel,
                );
                let written = (|| {
                    let mut zip = zip::ZipWriter::new(sink);
                    let options = zip::write::FileOptions::<()>::default();

                    // Write GDLPack manifest
                    zip.start_file("gdlpack.json", options)?;
                    zip.write_all(&serde_json::to_vec_pretty(&manifest)?)?;

                    // Write icon if present
                    if let (Some((icon_bytes, _)), Some(icon_path)) =
                        (&icon_data, &icon_archive_path)
                    {
                        zip.start_file(icon_path, options)?;
                        zip.write_all(icon_bytes)?;
                    }

                    // Write overrides
                    super::zip_excluding(
                        ZipMode::Create(&mut zip, options, notify_tx),
                        &basepath,
                        "overrides",
                        &filter,
                    )?;

                    zip.finish()?;
                    Ok::<_, anyhow::Error>(())
                })();
                if let Err(error) = written {
                    return Err(match stopped.get() {
                        Some(stop) => stop.into_error(&basepath, &filter),
                        None => error,
                    });
                }
                trace!("finished writing `{}`", send_path.to_string_lossy());
                Ok(())
            });

            tokio::select! {
                r = &mut ziptask => r??,
                _ = async {
                    let mut counter = 0u32;

                    loop {
                        if notify_rx.changed().await.is_ok() {
                            let (_, count) = *notify_rx.borrow();
                            counter += count as u32;
                            t_create_bundle.update_items(counter, file_count.max(1));
                        } else {
                            futures::future::pending().await
                        }
                    }
                } => {},
                _ = async {
                    match &cancel_token {
                        Some(token) => token.cancelled().await,
                        None => futures::future::pending().await,
                    }
                } => {
                    tracing::info!("ShareInstance: export cancelled, stopping zip task");
                    // The archive refuses its next write once cancelled, so this
                    // returns promptly; waiting keeps a cancelled share from
                    // compressing on in the background while a retry starts.
                    let _ = ziptask.await;
                    anyhow::bail!("Export cancelled");
                },
            }

            // If the destination directory was removed (e.g. share was cancelled),
            // skip the move — the caller no longer needs the file.
            if save_path.parent().map_or(true, |p| p.exists()) {
                #[cfg(test)]
                app.instance_manager()
                    .test_hooks
                    .pause("gdl_export_before_publish", instance_id)
                    .await;
                super::verify_linked_export_files(&app, instance_id, &linked_files).await?;
                tmpfile.try_rename_or_move(save_path).await?;
            } else {
                tracing::debug!(
                    "Export destination no longer exists, skipping move (share likely cancelled)"
                );
            }

            t_create_bundle.complete_items();

            Ok(())
        }
        .await;

            if let Err(e) = try_result {
                vtask.fail(e).await;
            }
        })
    });

    Ok(vtask_id)
}

#[cfg(test)]
mod test {
    use std::{
        collections::{HashMap, HashSet},
        fs::File,
        io::Read,
        sync::Arc,
    };

    use carbon_platforms::gdlauncher::manifest::schema::v1::{Manifest, PackFile};
    use flowtest::flowtest;
    use tracing_test::traced_test;
    use zip::ZipArchive;

    use crate::{
        domain::instance::{ExportEntry, ExportTarget, InstanceId, info},
        managers::instance::InstanceVersionSource,
    };

    #[traced_test]
    #[test]
    #[flowtest]
    fn _setup() -> anyhow::Result<(
        Arc<tokio::runtime::Runtime>,
        Arc<crate::TestEnv>,
        InstanceId,
    )> {
        let rt = tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .build()
            .unwrap();

        let rt = Arc::new(rt);

        rt.block_on(async {
            let app = Arc::new(crate::setup_managers_for_test().await);

            let default_group_id = app.instance_manager().get_default_group().await?;
            let instance_id = app
                .instance_manager()
                .create_instance(
                    default_group_id,
                    String::from("test-gdlpack"),
                    false,
                    InstanceVersionSource::Version(info::GameVersion::Standard(
                        info::StandardVersion {
                            release: String::from("1.16.5"),
                            modloaders: HashSet::from([info::ModLoader {
                                type_: info::ModLoaderType::Forge,
                                version: String::from("1.16.5-36.2.34"),
                            }]),
                        },
                    )),
                    String::new(),
                )
                .await?;

            let task = app
                .instance_manager()
                .install_curseforge_mod(instance_id, 247560, 4024011, false, None)
                .await?;

            app.task_manager().wait_with_log(task).await?;

            Ok((rt.clone(), app, instance_id))
        })
    }

    async fn run_export(
        app: &Arc<crate::TestEnv>,
        instance_id: InstanceId,
        filename: &str,
        export_entry: ExportEntry,
        self_contained_addons_bundling: bool,
    ) -> anyhow::Result<()> {
        let target_file = app
            .settings_manager()
            .runtime_path
            .get_root()
            .to_path()
            .join(filename);

        let task = app
            .instance_manager()
            .export_manager()
            .export_instance(
                instance_id,
                ExportTarget::Gdlauncher,
                target_file.clone(),
                self_contained_addons_bundling,
                export_entry,
                "1.0.0".to_string(),
            )
            .await?;

        app.task_manager().wait_with_log(task).await?;

        Ok(())
    }

    async fn check_export(
        app: &Arc<crate::TestEnv>,
        filename: &str,
        check: impl FnOnce(Manifest, ZipArchive<File>) -> anyhow::Result<()> + Send + 'static,
    ) -> anyhow::Result<()> {
        let target_file = app
            .settings_manager()
            .runtime_path
            .get_root()
            .to_path()
            .join(filename);

        tokio::task::spawn_blocking(|| {
            let mut zip = ZipArchive::new(File::open(target_file)?)?;

            let mut file = zip.by_name("gdlpack.json")?;
            let mut manifest_str = String::new();
            file.read_to_string(&mut manifest_str)?;
            drop(file);

            let manifest: Manifest = serde_json::from_str(&manifest_str)?;
            check(manifest, zip)
        })
        .await?
    }

    #[traced_test]
    #[test]
    #[flowtest(_setup: (rt, app, instance_id))]
    fn export_gdlpack_basic() -> anyhow::Result<()> {
        rt.block_on(async {
            run_export(
                &app,
                instance_id,
                "test.gdlpack",
                ExportEntry(HashMap::new()),
                true,
            )
            .await?;

            check_export(&app, "test.gdlpack", |manifest, _zip| {
                assert_eq!(manifest.format_version, 1);
                assert_eq!(manifest.name, "test-gdlpack");
                assert_eq!(manifest.dependencies.minecraft, "1.16.5");
                assert_eq!(manifest.dependencies.modloaders.len(), 1);
                assert_eq!(
                    manifest.dependencies.modloaders[0].version,
                    "1.16.5-36.2.34"
                );
                assert_eq!(manifest.overrides, "overrides");
                Ok(())
            })
            .await?;

            Ok(())
        })
    }

    #[traced_test]
    #[test]
    #[flowtest(_setup: (rt, app, instance_id))]
    fn export_gdlpack_with_mods_linked() -> anyhow::Result<()> {
        rt.block_on(async {
            run_export(
                &app,
                instance_id,
                "gdl_with_mods_linked.gdlpack",
                ExportEntry(HashMap::from([(String::from("mods"), None)])),
                false,
            )
            .await?;

            check_export(&app, "gdl_with_mods_linked.gdlpack", |manifest, mut zip| {
                // Should have 1 Platform entry for the resolvable mod
                let platform_count = manifest
                    .entries
                    .iter()
                    .filter(|e| matches!(e, PackFile::Platform(_)))
                    .count();
                assert_eq!(platform_count, 1);

                // Mod should NOT be in overrides (removed from filter)
                assert!(zip.by_name("overrides/mods/byg-1.3.6.jar").is_err());
                Ok(())
            })
            .await?;

            Ok(())
        })
    }

    #[traced_test]
    #[test]
    #[flowtest(_setup: (rt, app, instance_id))]
    fn export_gdlpack_with_mods_unlinked() -> anyhow::Result<()> {
        rt.block_on(async {
            run_export(
                &app,
                instance_id,
                "gdl_with_mods_unlinked.gdlpack",
                ExportEntry(HashMap::from([(String::from("mods"), None)])),
                true,
            )
            .await?;

            check_export(
                &app,
                "gdl_with_mods_unlinked.gdlpack",
                |manifest, mut zip| {
                    // No entries when bundling is ON (self-contained)
                    assert_eq!(manifest.entries.len(), 0);

                    // Mod SHOULD be in overrides (bundled directly)
                    assert!(zip.by_name("overrides/mods/byg-1.3.6.jar").is_ok());
                    Ok(())
                },
            )
            .await?;

            Ok(())
        })
    }

    #[traced_test]
    #[test]
    #[flowtest(_setup: (rt, app, instance_id))]
    fn export_gdlpack_without_mods_linked() -> anyhow::Result<()> {
        rt.block_on(async {
            run_export(
                &app,
                instance_id,
                "gdl_without_mods_linked.gdlpack",
                ExportEntry(HashMap::from([])),
                false,
            )
            .await?;

            check_export(
                &app,
                "gdl_without_mods_linked.gdlpack",
                |manifest, mut zip| {
                    // No entries when mods folder not in filter
                    assert_eq!(manifest.entries.len(), 0);

                    // No mods in overrides
                    assert!(zip.by_name("overrides/mods").is_err());
                    Ok(())
                },
            )
            .await?;

            Ok(())
        })
    }

    #[traced_test]
    #[test]
    #[flowtest(_setup: (rt, app, instance_id))]
    fn export_gdlpack_without_mods_unlinked() -> anyhow::Result<()> {
        rt.block_on(async {
            run_export(
                &app,
                instance_id,
                "gdl_without_mods_unlinked.gdlpack",
                ExportEntry(HashMap::from([])),
                true,
            )
            .await?;

            check_export(
                &app,
                "gdl_without_mods_unlinked.gdlpack",
                |manifest, mut zip| {
                    // No entries when mods folder not in filter
                    assert_eq!(manifest.entries.len(), 0);

                    // No mods in overrides
                    assert!(zip.by_name("overrides/mods").is_err());
                    Ok(())
                },
            )
            .await?;

            Ok(())
        })
    }
}
