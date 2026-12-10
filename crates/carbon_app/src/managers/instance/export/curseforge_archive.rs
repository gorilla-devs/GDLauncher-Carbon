use crate::{
    api::translation::Translation,
    domain::{
        instance::{ExportEntry, InstanceId, info::GameVersion},
        vtask::VisualTaskId,
    },
    managers::{
        AppInner,
        instance::{InstanceType, InvalidInstanceIdError, export::ZipMode},
        modplatforms::curseforge::convert_standard_version_to_cf_version,
        runtime_lifecycle::{ActivityPolicy, spawn_retained},
        vtask::{TaskState, VisualTask},
    },
};
use anyhow::anyhow;
use carbon_platforms::curseforge::manifest::{
    Manifest, ManifestFileReference, Minecraft, ModLoaders,
};
use std::{collections::HashMap, fs::File, io::Write, path::PathBuf, sync::Arc};
use tokio::sync::mpsc;
use tracing::trace;

use carbon_repos::repos::mod_file_cache as mfcdb;

pub async fn export_curseforge(
    app: Arc<AppInner>,
    instance_id: InstanceId,
    save_path: PathBuf,
    self_contained_addons_bundling: bool,
    mut filter: ExportEntry,
    version: Option<String>,
) -> anyhow::Result<(VisualTaskId, tokio::task::JoinHandle<()>)> {
    let instance_manager = app.instance_manager();
    let instances = instance_manager.instances.read().await;
    let instance = instances
        .get(&instance_id)
        .ok_or(InvalidInstanceIdError(instance_id))?;

    let basepath = app
        .settings_manager()
        .runtime_path
        .get_instances()
        .get_instance_path(&instance.shortpath)
        .get_data_path();

    let InstanceType::Valid(data) = &instance.type_ else {
        return Err(anyhow!("Instance {instance_id} is not in a valid state"));
    };

    let config = data.config.clone();

    drop(instances);

    let Some(game_version) = config.game_configuration.version else {
        return Err(anyhow!(
            "Instance {instance_id}'s game version is not known so it cannot be exported"
        ));
    };

    let GameVersion::Standard(game_version) = game_version else {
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

    let handle = spawn_retained(activity, move |_| {
        Box::pin(async move {
            let try_result: anyhow::Result<_> = async {
            let mut mods = Vec::new();
            let mut linked_files = Vec::new();

            let t_create_bundle = vtask.subtask(Translation::InstanceExportCreatingBundle);

            t_create_bundle.start_opaque();
            vtask
                .edit(|data| data.state = TaskState::Indeterminate)
                .await;

            if !self_contained_addons_bundling {
                let mods_filter = filter.0.get_mut("mods");

                if let Some(mods_filter) = mods_filter {
                    if mods_filter.is_none() {
                        let mut modsdir_entries = HashMap::new();

                        if let Ok(mut dir) = tokio::fs::read_dir(basepath.join("mods")).await {
                            while let Some(next) = dir.next_entry().await? {
                                let name = next.file_name();
                                let Some(name) = name.to_str() else { continue };
                                modsdir_entries.insert(name.to_string(), None);
                            }
                        }

                        *mods_filter = Some(ExportEntry(modsdir_entries));
                    }

                    let mods_filter = mods_filter.as_mut().map(|v| &mut v.0).unwrap();

                    // Re-read every mod before linking it: a same-size
                    // replacement must not ship as the old CurseForge file.
                    app.meta_cache_manager()
                        .override_caching_verified_and_wait(
                            crate::managers::metadata::cache::CacheEntityId::Instance(instance_id),
                            crate::managers::metadata::cache::VerifyScope::MODS,
                            true,
                            false,
                        )
                        .await?;

                    let instance_id_val = *instance_id;
                    let cached =
                        mfcdb::get_instance_cf_export_files(&app.db, instance_id_val).await?;

                    for row in cached {
                        let (Some(project_id), Some(file_id)) = (row.cf_project_id, row.cf_file_id) else { continue; };
                        if mods_filter.contains_key(&row.filename) {
                            let path = basepath.join("mods").join(&row.filename);
                            super::verify_linked_mod(&path, &row.sha512, row.file_stamp.as_deref()).await?;
                            linked_files.push((path, row.sha512));
                            mods_filter.remove(&row.filename);
                            mods.push((project_id, file_id));
                        }
                    }
                }
            }

            let mut file_count = 0;
            let mut size_count = 0;
            super::zip_excluding(
                ZipMode::<File, ()>::Count(&mut file_count, &mut size_count),
                &basepath,
                "overrides",
                &filter,
            )?;

            t_create_bundle.update_items(0, 100);

            let manifest = Manifest {
                minecraft: convert_standard_version_to_cf_version(game_version.clone())?,
                manifest_type: String::from("minecraftModpack"),
                manifest_version: 1,
                name: config.name,
                version,
                author: String::new(),
                overrides: String::from("overrides"),
                files: mods
                    .iter()
                    .map(|(project_id, file_id)| ManifestFileReference {
                        project_id: *project_id,
                        file_id: *file_id,
                        required: true,
                    })
                    .collect(),
            };

            let tmpfile = app
                .settings_manager()
                .runtime_path
                .get_temp()
                .maketmpfile()
                .await?;

            let send_path = tmpfile.to_path_buf();
            let (notify_tx, mut notify_rx) = tokio::sync::watch::channel::<(u64, u64)>(
                (0, 0)
            );

            let ziptask = tokio::task::spawn_blocking(move || {
                let mut zip = zip::ZipWriter::new(File::create(&send_path)?);
                let options = zip::write::FileOptions::<()>::default();
                zip.start_file("manifest.json", options)?;
                zip.write_all(&serde_json::to_vec_pretty(&manifest)?)?;

                super::zip_excluding(
                    ZipMode::Create(&mut zip, options, notify_tx),
                    &basepath,
                    "overrides",
                    &filter,
                )?;

                zip.finish()?;
                trace!("finished writing `{}`", send_path.to_string_lossy());
                Ok::<_, anyhow::Error>(())
            });

            t_create_bundle.complete_opaque();

            vtask
                .edit(|data| data.state = TaskState::KnownProgress)
                .await;

            t_create_bundle.update_items(0, 100);

            tokio::select! {
                r = ziptask => r??,
                _ = async {
                    let mut counter = 0;
                    let mut size = 0;

                    loop {
                        if notify_rx.changed().await.is_ok() {
                            let (bytes_read, count) = notify_rx.borrow().clone();

                            counter += count;
                            size += bytes_read;

                            const SIZE_WEIGHT: f64 = 0.6;
                            const COUNT_WEIGHT: f64 = 0.4;

                            let estimated_total_files = file_count;
                            let estimated_total_size = size_count;

                            let count_progress = (counter as f64 / estimated_total_files as f64).min(1.0);
                            let size_progress = (size as f64 / estimated_total_size as f64).min(1.0);

                            let weighted_progress = (count_progress * COUNT_WEIGHT + size_progress * SIZE_WEIGHT) * 100.0;

                            let computed_curr = weighted_progress as u32;

                            t_create_bundle.update_items(computed_curr, 100);
                        } else {
                            futures::future::pending().await
                        }
                    }
                } => {},
            }

            super::verify_linked_export_files(&app, instance_id, &linked_files).await?;
            tmpfile.try_rename_or_move(save_path).await?;

            t_create_bundle.complete_items();

            Ok(())
        }
        .await;

            if let Err(e) = try_result {
                vtask.fail(e).await;
            }
        })
    });

    Ok((vtask_id, handle))
}

#[cfg(test)]
mod test {
    use std::{
        collections::{HashMap, HashSet},
        fs::File,
        io::Read,
        sync::Arc,
    };

    use flowtest::flowtest;
    use tracing_test::traced_test;
    use zip::ZipArchive;

    use crate::{
        domain::instance::{ExportEntry, InstanceId, info},
        managers::instance::{InstanceVersionSource, export::ExportTarget},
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
                    String::from("test"),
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
                ExportTarget::Curseforge,
                target_file.clone(),
                self_contained_addons_bundling,
                export_entry,
                String::from("1.0.0"),
            )
            .await?;

        app.task_manager().wait_with_log(task).await?;

        Ok(())
    }

    async fn check_export(
        app: &Arc<crate::TestEnv>,
        filename: &str,
        check: impl FnOnce(String, ZipArchive<File>) -> anyhow::Result<()> + Send + 'static,
    ) -> anyhow::Result<()> {
        let target_file = app
            .settings_manager()
            .runtime_path
            .get_root()
            .to_path()
            .join(filename);

        tokio::task::spawn_blocking(|| {
            let mut zip = ZipArchive::new(File::open(target_file)?)?;

            let mut file = zip.by_name("manifest.json")?;
            let mut manifest = String::new();
            file.read_to_string(&mut manifest)?;
            drop(file);

            check(manifest, zip)
        })
        .await?
    }

    #[traced_test]
    #[test]
    #[flowtest(_setup: (rt, app, instance_id))]
    fn export_with_folder_linked() -> anyhow::Result<()> {
        rt.block_on(async {
            run_export(
                &app,
                instance_id,
                "folder_linked.zip",
                ExportEntry(HashMap::from([(String::from("mods"), None)])),
                false,
            )
            .await?;

            check_export(&app, "folder_linked.zip", |manifest, mut zip| {
                crate::assert_eq_display!(
                    manifest,
                    r#"{
  "minecraft": {
    "version": "1.16.5",
    "modLoaders": [
      {
        "id": "forge-36.2.34",
        "primary": true
      }
    ]
  },
  "manifestType": "minecraftModpack",
  "manifestVersion": 1,
  "name": "test",
  "version": "1.0.0",
  "author": "",
  "overrides": "overrides",
  "files": [
    {
      "projectID": 247560,
      "fileID": 4024011,
      "required": true
    }
  ]
}"#
                );

                assert!(zip.by_name("overrides/mods").is_err());
                Ok(())
            })
            .await?;

            Ok(())
        })
    }

    #[traced_test]
    #[test]
    #[flowtest(_setup: (rt, app, instance_id))]
    fn export_with_folder_unlinked() -> anyhow::Result<()> {
        rt.block_on(async {
            run_export(
                &app,
                instance_id,
                "folder_unlinked.zip",
                ExportEntry(HashMap::from([(String::from("mods"), None)])),
                true,
            )
            .await?;

            check_export(&app, "folder_unlinked.zip", |manifest, mut zip| {
                crate::assert_eq_display!(
                    manifest,
                    r#"{
  "minecraft": {
    "version": "1.16.5",
    "modLoaders": [
      {
        "id": "forge-36.2.34",
        "primary": true
      }
    ]
  },
  "manifestType": "minecraftModpack",
  "manifestVersion": 1,
  "name": "test",
  "version": "1.0.0",
  "author": "",
  "overrides": "overrides",
  "files": []
}"#
                );

                assert!(zip.by_name("overrides/mods/byg-1.3.6.jar").is_ok());
                Ok(())
            })
            .await?;

            Ok(())
        })
    }

    #[traced_test]
    #[test]
    #[flowtest(_setup: (rt, app, instance_id))]
    fn export_without_folder_linked() -> anyhow::Result<()> {
        rt.block_on(async {
            run_export(
                &app,
                instance_id,
                "nofolder_linked.zip",
                ExportEntry(HashMap::from([])),
                false,
            )
            .await?;

            check_export(&app, "nofolder_linked.zip", |manifest, mut zip| {
                crate::assert_eq_display!(
                    manifest,
                    r#"{
  "minecraft": {
    "version": "1.16.5",
    "modLoaders": [
      {
        "id": "forge-36.2.34",
        "primary": true
      }
    ]
  },
  "manifestType": "minecraftModpack",
  "manifestVersion": 1,
  "name": "test",
  "version": "1.0.0",
  "author": "",
  "overrides": "overrides",
  "files": []
}"#
                );

                assert!(zip.by_name("overrides/mods").is_err());
                Ok(())
            })
            .await?;

            Ok(())
        })
    }

    #[traced_test]
    #[test]
    #[flowtest(_setup: (rt, app, instance_id))]
    fn export_without_folder_unlinked() -> anyhow::Result<()> {
        rt.block_on(async {
            run_export(
                &app,
                instance_id,
                "nofolder_unlinked.zip",
                ExportEntry(HashMap::from([])),
                true,
            )
            .await?;

            check_export(&app, "nofolder_unlinked.zip", |manifest, mut zip| {
                crate::assert_eq_display!(
                    manifest,
                    r#"{
  "minecraft": {
    "version": "1.16.5",
    "modLoaders": [
      {
        "id": "forge-36.2.34",
        "primary": true
      }
    ]
  },
  "manifestType": "minecraftModpack",
  "manifestVersion": 1,
  "name": "test",
  "version": "1.0.0",
  "author": "",
  "overrides": "overrides",
  "files": []
}"#
                );

                assert!(zip.by_name("overrides/mods").is_err());
                Ok(())
            })
            .await?;

            Ok(())
        })
    }

    #[traced_test]
    #[test]
    #[flowtest(_setup: (rt, app, instance_id))]
    fn export_with_fake_folder_linked() -> anyhow::Result<()> {
        rt.block_on(async {
            run_export(
                &app,
                instance_id,
                "fakefolder_linked.zip",
                ExportEntry(HashMap::from([(
                    String::from("mods"),
                    Some(ExportEntry(HashMap::from([(
                        String::from("fake-mod.jar"),
                        None,
                    )]))),
                )])),
                true,
            )
            .await?;

            check_export(&app, "fakefolder_linked.zip", |manifest, mut zip| {
                crate::assert_eq_display!(
                    manifest,
                    r#"{
  "minecraft": {
    "version": "1.16.5",
    "modLoaders": [
      {
        "id": "forge-36.2.34",
        "primary": true
      }
    ]
  },
  "manifestType": "minecraftModpack",
  "manifestVersion": 1,
  "name": "test",
  "version": "1.0.0",
  "author": "",
  "overrides": "overrides",
  "files": []
}"#
                );

                assert!(zip.by_name("overrides/mods").is_err());
                Ok(())
            })
            .await?;

            Ok(())
        })
    }
}
