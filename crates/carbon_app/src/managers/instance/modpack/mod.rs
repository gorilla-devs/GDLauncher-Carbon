use super::{InstanceData, InstanceManager, InstanceType};
use crate::{
    domain::{
        instance::{
            AddonType, InstanceId,
            info::{self, CurseforgeModpack, Modpack, ModpackInfo, ModrinthModpack},
        },
        vtask::VisualTaskId,
    },
    managers::{ManagerRef, instance::InvalidInstanceIdError},
    util::NormalizedWalkdir,
};
use anyhow::{Context, bail};
use carbon_platforms::{
    curseforge::{
        self,
        filters::{
            ModFilesParameters, ModFilesParametersQuery, ModParameters, ModsParameters,
            ModsParametersBody,
        },
    },
    modrinth::{project::ProjectVersionsFilters, search::ProjectID},
};
use carbon_repos::repos::mod_file_cache as mfcdb;
use carbon_rt_path::InstancePath;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::path::{Component, Path, PathBuf};

pub mod apply_plan;
pub mod disk_scan;
mod imported_baseline;
pub(crate) mod kept_files;
pub use imported_baseline::ChangeVersionRefusal;
#[cfg(test)]
pub(crate) use imported_baseline::inventory_fixture;
pub mod origin_check;
pub mod packinfo;
pub(crate) mod same_mod;
pub(crate) mod session;

/// The same failure can reach the player through a launch task or an RPC.
/// Keep the diagnostic in the log and send a short fallback to older clients.
#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub(crate) enum SetupFailure {
    #[error(
        "This unfinished setup belongs to another instance. Finish setup on the original instance first."
    )]
    OtherInstance,
    #[error("Setup changed while GDLauncher was working. Reopen the instance and try again.")]
    Changed,
    #[error("Repair settings changed. Open Repair again and review your choices.")]
    RepairChanged,
    #[error(
        "GDLauncher couldn’t verify the original modpack files. Use Repair or import the pack as a new instance."
    )]
    PackFiles,
    #[error(
        "GDLauncher couldn’t safely resume the unfinished install. Keep the instance folder and contact support."
    )]
    Recovery,
    #[error("GDLauncher couldn’t safely cancel setup. Open Repair to review your options.")]
    Cancel,
}

impl SetupFailure {
    pub(crate) fn report(self, detail: impl std::fmt::Display) -> Self {
        tracing::warn!(reason = %detail, "{}", self);
        self
    }
}

impl crate::error::FeErrorCode for SetupFailure {
    fn error_code(&self) -> &'static str {
        match self {
            Self::OtherInstance => "SETUP_OTHER_INSTANCE",
            Self::Changed => "SETUP_CHANGED",
            Self::RepairChanged => "REPAIR_CHANGED",
            Self::PackFiles => "SETUP_PACK_FILES",
            Self::Recovery => "SETUP_RECOVERY",
            Self::Cancel => "SETUP_CANCEL",
        }
    }
}

/// The version changes each instance is checking: usually one, but a request
/// can wait for the gate behind another whose modal was closed.
pub(super) type VersionChangeChecks =
    dashmap::DashMap<InstanceId, Vec<std::sync::Arc<tokio_util::sync::CancellationToken>>>;

/// Makes a version change's check stoppable through
/// `cancel_version_change_check` while it lives.
struct VersionChangeCheck<'a> {
    checks: &'a VersionChangeChecks,
    instance_id: InstanceId,
    cancel: std::sync::Arc<tokio_util::sync::CancellationToken>,
}

impl<'a> VersionChangeCheck<'a> {
    fn begin(
        checks: &'a VersionChangeChecks,
        instance_id: InstanceId,
        cancel: &tokio_util::sync::CancellationToken,
    ) -> Self {
        let cancel = std::sync::Arc::new(cancel.clone());
        checks.entry(instance_id).or_default().push(cancel.clone());
        Self {
            checks,
            instance_id,
            cancel,
        }
    }
}

impl Drop for VersionChangeCheck<'_> {
    fn drop(&mut self) {
        self.checks.remove_if_mut(&self.instance_id, |_, running| {
            running.retain(|cancel| !std::sync::Arc::ptr_eq(cancel, &self.cancel));
            running.is_empty()
        });
    }
}

impl ManagerRef<'_, InstanceManager> {
    pub async fn check_curseforge_modpack_updates(
        self,
        instance_id: InstanceId,
    ) -> anyhow::Result<()> {
        let instances = self.instances.read().await;
        let instance = instances
            .get(&instance_id)
            .ok_or(InvalidInstanceIdError(instance_id))?;

        let data = instance.data()?;

        let Some(ModpackInfo {
            modpack: Modpack::Curseforge(modpack),
            ..
        }) = data.config.modpack.clone()
        else {
            bail!("Instance is not a curseforge modpack");
        };

        drop(instances);

        let response = self
            .app
            .modplatforms_manager()
            .curseforge
            .get_mod_files(ModFilesParameters {
                mod_id: modpack.project_id as i32,
                query: ModFilesParametersQuery {
                    game_version: None,
                    mod_loader_type: None,
                    game_version_type_id: None,
                    index: None,
                    page_size: None,
                },
            })
            .await?;

        let has_update = !response
            .data
            .first()
            .map(|file| file.id as u32 == modpack.file_id)
            .unwrap_or(false);

        let mut instances = self.instances.write().await;
        let instance = instances
            .get_mut(&instance_id)
            .ok_or(InvalidInstanceIdError(instance_id))?;

        let data = instance.data_mut()?;
        data.modpack_update_curseforge = Some(has_update);

        Ok(())
    }

    pub async fn check_modrinth_modpack_updates(
        self,
        instance_id: InstanceId,
    ) -> anyhow::Result<()> {
        let instances = self.instances.read().await;
        let instance = instances
            .get(&instance_id)
            .ok_or(InvalidInstanceIdError(instance_id))?;

        let data = instance.data()?;

        let Some(ModpackInfo {
            modpack: Modpack::Modrinth(modpack),
            ..
        }) = data.config.modpack.clone()
        else {
            bail!("Instance is not a modrinth modpack");
        };

        drop(instances);

        let response = self
            .app
            .modplatforms_manager()
            .modrinth
            .get_project_versions(ProjectVersionsFilters {
                project_id: ProjectID(modpack.project_id),
                game_versions: Some(Vec::new()),
                loaders: Some(Vec::new()),
                offset: None,
                limit: None,
            })
            .await?;

        let has_update = response
            .0
            .first()
            .map(|v| v.id != modpack.version_id)
            .unwrap_or(false);

        let mut instances = self.instances.write().await;
        let instance = instances
            .get_mut(&instance_id)
            .ok_or(InvalidInstanceIdError(instance_id))?;

        let data = instance.data_mut()?;
        data.modpack_update_modrinth = Some(has_update);

        Ok(())
    }

    /// Change the modpack (hence modpack version) of an instance.
    /// While this could also change between different modpack (and modplatforms), the usual use case is to change
    /// between modpack versions.
    pub async fn change_modpack(
        self,
        instance_id: InstanceId,
        modpack: Modpack,
    ) -> anyhow::Result<VisualTaskId> {
        let activity = self.app.runtime_lifecycle.admit_owned(
            format!("instance {instance_id} setup producer"),
            crate::managers::runtime_lifecycle::ActivityPolicy::Installer,
        )?;
        let app = self.app.clone();
        crate::managers::runtime_lifecycle::spawn_retained(activity, move |activity| {
            Box::pin(async move {
                app.instance_manager()
                    .change_modpack_owned(instance_id, modpack, activity)
                    .await
            })
        })
        .await?
    }

    /// Stops every installed-version check a version change of this instance
    /// is running, if any: each change then ends with
    /// [`ChangeVersionRefusal::Cancelled`] and its setup never starts. Once
    /// the setup has started this does nothing; the task runs on as usual.
    pub fn cancel_version_change_check(self, instance_id: InstanceId) {
        if let Some(checks) = self.version_change_checks.get(&instance_id) {
            for check in checks.iter() {
                check.cancel();
            }
        }
    }

    async fn change_modpack_owned(
        self,
        instance_id: InstanceId,
        modpack: Modpack,
        runtime_activity: &mut Option<crate::managers::runtime_lifecycle::RuntimeActivity>,
    ) -> anyhow::Result<VisualTaskId> {
        use super::run::LaunchState;
        // A check can download a whole pack archive and hash every file, so
        // the player can stop it, and a quit never waits for it. Stoppable
        // from the start, as the request may first wait for the gate.
        let cancel = runtime_activity
            .as_ref()
            .context("version change lost its runtime activity")?
            .cancellation()
            .child_token();
        let check = VersionChangeCheck::begin(&self.version_change_checks, instance_id, &cancel);
        let operation = tokio::select! {
            biased;
            _ = cancel.cancelled() => return Err(ChangeVersionRefusal::Cancelled.into()),
            operation = self.lock_instance(instance_id) => operation,
        };
        let instances = self.instances.read().await;
        let instance = instances
            .get(&instance_id)
            .ok_or(InvalidInstanceIdError(instance_id))?;

        let data = instance.data()?;
        if data.config.modpack.is_none() {
            anyhow::bail!("Instance does not have an associated modpack");
        }

        match data.state {
            LaunchState::Inactive { .. } => {}
            _ => {
                anyhow::bail!(
                    "Cannot change the modpack version while the instance is launching, queued, running, or being deleted"
                );
            }
        }

        let runtime_path = self.app.settings_manager().runtime_path.clone();
        let instance_path = runtime_path
            .get_instances()
            .get_instance_path(&instance.shortpath);

        let installed_pack = data.config.modpack.as_ref().unwrap().modpack.clone();
        drop(instances);

        let requests_installed = modpack == installed_pack;
        let pack_version_text = serde_json::to_string(&PackVersionFile::from(modpack))?;

        let setup_path = instance_path.get_root().join(".setup");

        if setup_path.exists() {
            anyhow::bail!(
                "Instance has not completed the setup phase, attempting to change the modpack may irreparably damage it."
            );
        }

        let platform = imported_baseline::platform(&installed_pack);
        let baseline = imported_baseline::ensure_cancellable(
            &instance_path.get_root(),
            platform,
            &cancel,
            imported_baseline::resolve(self.app, &installed_pack, &cancel),
        )
        .await?;
        #[cfg(test)]
        self.test_hooks.pause("change_checked", instance_id).await;
        // The check only looks between files, so a cancel can land after its last
        // look; any cancel up to here counts. A record it wrote stays for the next
        // attempt.
        drop(check);
        if cancel.is_cancelled() {
            return Err(ChangeVersionRefusal::Cancelled.into());
        }
        // Before a setup exists: one for this version could only fail, and it
        // would keep the instance from starting until it is cancelled.
        if requests_installed
            && matches!(
                baseline,
                imported_baseline::Baseline::Unavailable { gone: true }
            )
        {
            return Err(ChangeVersionRefusal::VersionGone.into());
        }

        self.run_prepare_with_setup_cleanup(
            instance_id,
            operation,
            runtime_activity.take().unwrap(),
            session::Request {
                producer: session::Producer::Change,
                kind: session::Kind::Pack,
                files: vec![(
                    "change-pack-version.json".into(),
                    pack_version_text.into_bytes(),
                )],
                options: None,
                reset: false,
                replaces: None,
                warnings: baseline.warning(platform).into_iter().collect(),
            },
        )
        .await
    }

    /// Repairs the instance's current modpack: runs the pack pipeline in repair
    /// mode (the `.setup/repair` marker), restoring missing or damaged files.
    /// A pending setup of any kind, including one left by 2.0.40, is retired to
    /// `.setup-cancelled-<operation|legacy>-<uuid>` while it is still the one
    /// `expected_pending` names. Refused while the instance launches or runs.
    pub async fn repair_modpack(
        self,
        instance_id: InstanceId,
        options: RepairMarkerFile,
        expected_pending: Option<String>,
    ) -> anyhow::Result<VisualTaskId> {
        let activity = self.app.runtime_lifecycle.admit_owned(
            format!("instance {instance_id} repair producer"),
            crate::managers::runtime_lifecycle::ActivityPolicy::Installer,
        )?;
        let app = self.app.clone();
        crate::managers::runtime_lifecycle::spawn_retained(activity, move |activity| {
            Box::pin(async move {
                app.instance_manager()
                    .repair_modpack_owned(instance_id, options, expected_pending, activity)
                    .await
            })
        })
        .await?
    }

    async fn repair_modpack_owned(
        self,
        instance_id: InstanceId,
        mut options: RepairMarkerFile,
        expected_pending: Option<String>,
        runtime_activity: &mut Option<crate::managers::runtime_lifecycle::RuntimeActivity>,
    ) -> anyhow::Result<VisualTaskId> {
        use super::run::LaunchState;
        let operation = self.lock_instance(instance_id).await;
        let instances = self.instances.read().await;
        let instance = instances
            .get(&instance_id)
            .ok_or(InvalidInstanceIdError(instance_id))?;

        let data = instance.data()?;
        let modpack = data
            .config
            .modpack
            .as_ref()
            .map(|m| m.modpack.clone())
            .ok_or_else(|| {
                anyhow::anyhow!("Instance does not have an associated modpack to repair")
            })?;

        match data.state {
            LaunchState::Inactive { .. } => {}
            _ => {
                anyhow::bail!(
                    "Cannot repair while the instance is launching, queued, running, or being deleted"
                );
            }
        }

        // Reject a malformed cleanup path before anything on disk changes.
        // `run/modpack.rs::apply_user_cleanup` does the checks that need packinfo.
        for path in &options.cleanup_paths {
            if normalize_cleanup_path(path).is_none() {
                anyhow::bail!(SetupFailure::RepairChanged.report(format_args!(
                    "repair cleanup path {path:?} is not a valid packinfo-style path"
                )));
            }
        }

        let runtime_path = self.app.settings_manager().runtime_path.clone();
        let instance_path = runtime_path
            .get_instances()
            .get_instance_path(&instance.shortpath);

        drop(instances);

        #[cfg(test)]
        self.test_hooks
            .pause("repair_prechecked", instance_id)
            .await;

        // The setup this repair replaces must still be the one the user chose
        // to discard: never one accepted after the dialog opened.
        let (status, pending) = self.inspect_pending_setup(instance_id).await?;
        if status.discard_token != expected_pending {
            bail!(
                "This instance's unfinished install or update changed after Repair was opened, so nothing was changed. Open Repair again to see what it will do."
            );
        }
        let target = pending
            .as_ref()
            .and_then(|pending| pending.target.clone())
            .unwrap_or_else(|| modpack.clone());
        // Continuing an interrupted change finishes it, so this task says what
        // that change would have said.
        let warnings = pending
            .as_ref()
            .filter(|pending| pending.interrupted && pending.target.is_some())
            .map(|pending| pending.warnings.clone())
            .unwrap_or_default();
        let replaces = pending.map(|pending| session::Replaced {
            label: pending.label,
            interrupted: pending.interrupted,
            keep_payload: pending.keep_payload,
        });
        // Cleanup selections come from a preview of the installed record,
        // which is withheld when that record may not describe the files.
        if status.preview_withheld && !options.cleanup_selections.is_empty() {
            bail!(
                "Files can't be selected for removal while an unfinished install or update is replaced. Repair without selecting files, then open Repair again to remove them."
            );
        }

        let context = PackProofContext::from(&modpack);
        let origin = self.origin_checks.read().await.get(&instance_id).cloned();
        validate_cleanup_selections(&options.cleanup_selections, &context, origin.as_ref())?;
        if !options.cleanup_paths.is_empty() {
            tracing::warn!("legacy path-only repair cleanup is unbound and will be preserved");
        }
        // Kept in the repair marker for a retry.
        options.cleanup_batch = if options.cleanup_selections.is_empty() {
            None
        } else {
            match create_cleanup_batch(&instance_path.get_root()) {
                Ok(batch) => Some(batch),
                Err(error) => {
                    tracing::warn!("cleanup will be preserved: {error:#}");
                    None
                }
            }
        };

        let repair_marker_text = serde_json::to_string(&options)?;
        let pack_version_text = serde_json::to_string(&PackVersionFile::from(target))?;

        self.run_prepare_with_setup_cleanup(
            instance_id,
            operation,
            runtime_activity.take().unwrap(),
            session::Request {
                producer: session::Producer::Repair,
                kind: session::Kind::Pack,
                files: vec![
                    ("repair".into(), repair_marker_text.into_bytes()),
                    (
                        "change-pack-version.json".into(),
                        pack_version_text.into_bytes(),
                    ),
                ],
                options: Some(options),
                reset: true,
                replaces,
                warnings,
            },
        )
        .await
    }

    async fn run_prepare_with_setup_cleanup(
        self,
        instance_id: InstanceId,
        operation: super::InstanceOperationGuard,
        runtime_activity: crate::managers::runtime_lifecycle::RuntimeActivity,
        request: session::Request,
    ) -> anyhow::Result<VisualTaskId> {
        self.prepare_game_admitted(
            instance_id,
            None,
            None,
            true,
            operation,
            runtime_activity,
            Some(request),
        )
        .await
        .map(|result| result.1)
    }

    pub async fn pending_setup(
        self,
        instance_id: InstanceId,
    ) -> anyhow::Result<PendingSetupStatus> {
        let _operation = self.lock_instance(instance_id).await;
        self.pending_setup_owned(instance_id).await
    }

    async fn pending_setup_owned(
        self,
        instance_id: InstanceId,
    ) -> anyhow::Result<PendingSetupStatus> {
        Ok(self.inspect_pending_setup(instance_id).await?.0)
    }

    /// The pending setup's status, and what a Repair does with it (`None`
    /// when nothing is pending). Requires the instance gate.
    async fn inspect_pending_setup(
        self,
        instance_id: InstanceId,
    ) -> anyhow::Result<(PendingSetupStatus, Option<PendingRepair>)> {
        let (shortpath, current) = self.current_config(instance_id).await?;
        let root = self
            .app
            .settings_manager()
            .runtime_path
            .get_instances()
            .get_instance_path(&shortpath)
            .get_root();
        let configured = current.modpack.as_ref().map(|p| &p.modpack);
        let inactive = {
            let instances = self.instances.read().await;
            matches!(
                instances
                    .get(&instance_id)
                    .ok_or(InvalidInstanceIdError(instance_id))?
                    .data()?
                    .state,
                super::run::LaunchState::Inactive { .. }
            )
        };
        // A replacement a crash left half-written is the pending setup. Only
        // while Inactive: a running preparation handles its own setup.
        if inactive {
            if let Err(error) = session::settle_replacement(&root).await {
                tracing::warn!(?error, "unfinished setup replacement left as is");
            }
        }
        let mut status = PendingSetupStatus {
            pending: root.join(".setup").try_exists()?,
            operation: None,
            installed_version: configured.map(|p| PackProofContext::from(p).version_id),
            pending_version: None,
            can_cancel: false,
            reason: None,
            repair_version: configured.map(|p| PackProofContext::from(p).version_id),
            preview_withheld: false,
            can_resume: false,
            busy: !inactive,
            discard_token: None,
        };
        if !status.pending {
            return Ok((status, None));
        }
        let mut loaded = match session::Session::load(&root).await {
            // A 2.0.40 setup without a record that never reached apply gets its
            // session here, so the dialog can offer Cancel. Only while Inactive.
            Ok(None) if inactive => {
                session::Session::adopt_legacy(&root, instance_id, &current).await
            }
            other => other,
        };
        // A pack request that is not this instance's own (copied by a
        // duplicate, or kept from an earlier registration of the folder) and
        // whose archive hadn't arrived yet becomes this instance's own here,
        // as Play would make it, so it can be cancelled back to the
        // instance's own installed version like the source's can.
        if let Ok(Some(saved)) = &loaded {
            if inactive
                && saved.kind == session::Kind::Pack
                && matches!(
                    saved.copy_qualification(&root, instance_id).await,
                    Ok(Some(true))
                )
            {
                loaded = saved.qualify_copy(&root, instance_id).await.map(Some);
            }
        }
        // What Repair does with it: retire it, whatever it is, and install the
        // configured pack, or the pack an interrupted apply was installing.
        let mut repair = match &loaded {
            Ok(Some(session)) => {
                let mut interrupted = session.interrupted(&root);
                // Only a damaged request of a repair that continues an
                // interrupted setup fails here; Play refuses it as well.
                let target = session.repair_target().unwrap_or_else(|error| {
                    tracing::debug!(?error, "repairing the configured pack instead");
                    interrupted = true;
                    None
                });
                PendingRepair {
                    label: session.operation.clone(),
                    target,
                    interrupted,
                    keep_payload: session.changed_files(&root)
                        && session.producer != session::Producer::Repair,
                    warnings: session.warnings.clone(),
                }
            }
            // Without a readable record, the configured pack (2.0.40 wrote an
            // update's pack there before applying it).
            _ => {
                let changed_files = session::unrecorded_interrupted(&root, &current);
                PendingRepair {
                    label: "legacy".into(),
                    target: None,
                    interrupted: changed_files,
                    keep_payload: changed_files,
                    warnings: Vec::new(),
                }
            }
        };
        // The preview plans the configured pack over its installed record.
        repair.interrupted |= repair
            .target
            .as_ref()
            .is_some_and(|target| Some(target) != configured);
        status.repair_version = repair
            .target
            .as_ref()
            .or(configured)
            .map(|p| PackProofContext::from(p).version_id);
        status.preview_withheld = repair.interrupted;
        match loaded {
            Ok(Some(session)) if session.owned_by(instance_id) => {
                status.operation = Some(session.operation.clone());
                status.can_resume = inactive;
                // Display only; `Session::load` already proved both parse.
                let version = |config: &str| {
                    super::schema::parse_instance_config(config)
                        .ok()
                        .and_then(|config| config.modpack)
                        .map(|p| PackProofContext::from(&p.modpack).version_id)
                };
                status.installed_version = version(&session.installed_config);
                if let Some(pending) = &session.pending_config {
                    status.pending_version = version(pending);
                } else if let Ok(text) = tokio::fs::read_to_string(root.join(".setup/change-pack-version.json")).await {
                    if let Ok(pack) = serde_json::from_str::<PackVersionFile>(&text) { status.pending_version = Some(PackProofContext::from(&Modpack::from(pack)).version_id); }
                }
                status.reason = session.cancel_refusal(&root, &current, !inactive)?;
                status.can_cancel = status.reason.is_none();
            }
            Ok(None) if !inactive => status.reason = Some("Wait for the current operation to finish before cancelling.".into()),
            // Play resumes these from the original archive or as a completed install.
            Ok(None) if session::legacy_resumed_by_play(&root).unwrap_or(false) => {
                status.can_resume = true;
                status.reason = Some("An earlier launcher version didn't finish this modpack's install or update. Press Play to finish it.".into());
            }
            Ok(None) => status.reason = Some("An earlier launcher version was interrupted while applying this setup's files, so it can't be cancelled safely. Its files have been kept.".into()),
            Ok(Some(session)) => {
                // A record that is not this instance's own: copied by a
                // duplicate, written before the instance had an id, or kept
                // from an earlier registration of the folder (see
                // `Session::binds_to`). Play continues it under this
                // instance's identity when it qualifies or still has its
                // original archive.
                let continues = matches!(session.copy_qualification(&root, instance_id).await, Ok(Some(true)))
                    || session.binds_to(instance_id) && session::has_original_archive(&root.join(".setup"));
                let copied = session.copied_to == Some(instance_id.0);
                status.can_resume = continues && inactive;
                status.reason = Some(match (continues, copied) {
                    (true, true) => "This instance was copied while its setup was unfinished. Press Play to finish it for this copy.".into(),
                    (true, false) => "This instance's setup hasn't finished. Press Play to finish it.".into(),
                    (false, _) => super::mods::uncontinued_setup_refusal(&current, super::mods::PendingChange::Play, copied),
                });
            }
            Err(error) => {
                tracing::warn!(?error, "could not verify pending setup");
                status.reason = Some(SetupFailure::Recovery.to_string());
            }
        }
        status.discard_token = Some(status.operation.clone().unwrap_or_else(|| "legacy".into()));
        Ok((status, Some(repair)))
    }

    pub async fn cancel_pending_setup(
        self,
        instance_id: InstanceId,
        expected_operation: String,
    ) -> anyhow::Result<()> {
        let _runtime_activity = self
            .app
            .runtime_lifecycle
            .admit(format!("instance {instance_id} cancel setup"))?;
        let _operation = self.lock_instance(instance_id).await;
        let status = self.pending_setup_owned(instance_id).await?;
        if status.operation.as_deref() != Some(&expected_operation) {
            bail!(
                SetupFailure::Cancel
                    .report("pending operation changed; refresh its status before cancelling")
            );
        }
        if !status.can_cancel {
            bail!(
                "{}",
                status
                    .reason
                    .unwrap_or_else(|| "pending setup cannot be safely cancelled".into())
            );
        }
        let (shortpath, _) = self.current_config(instance_id).await?;
        let root = self
            .app
            .settings_manager()
            .runtime_path
            .get_instances()
            .get_instance_path(&shortpath)
            .get_root();
        let owner = session::Owner {
            instance_id: instance_id.0,
            operation: expected_operation,
        };
        self.retire_unapplied_setup(instance_id, &root, &owner)
            .await
    }

    /// Gives up the version change this instance's own preparation was making,
    /// when it has changed nothing yet, so the instance stays on its installed
    /// version (as [`cancel_pending_setup`](Self::cancel_pending_setup) does).
    /// Called by the preparation itself (see `run::modpack::UpdateLostFiles`).
    pub(super) async fn abandon_version_change(
        self,
        instance_id: InstanceId,
        owner: &session::Owner,
    ) -> anyhow::Result<()> {
        let _operation = self.lock_instance(instance_id).await;
        let (shortpath, current) = self.current_config(instance_id).await?;
        let root = self
            .app
            .settings_manager()
            .runtime_path
            .get_instances()
            .get_instance_path(&shortpath)
            .get_root();
        let session = session::Session::require(&root, owner).await?;
        if session.producer != session::Producer::Change {
            bail!("only a version change can be given up for the installed version");
        }
        if let Some(reason) = session.cancel_refusal(&root, &current, false)? {
            bail!("{reason}");
        }
        self.retire_unapplied_setup(instance_id, &root, owner).await
    }

    /// Settles the pending update or repair of an instance that leaves its pack
    /// (being unpaired, or unpaired while it waited). Without the link nothing
    /// offers to cancel it, so every Play would try it again.
    ///
    /// One that changed nothing is cancelled; one that may have changed files is
    /// left to finish. Any other pending setup stays as it is. `busy` is whether
    /// another operation runs on the instance. Requires the instance gate.
    pub(super) async fn settle_unlinked_setup(
        self,
        instance_id: InstanceId,
        root: &Path,
        current: &info::Instance,
        busy: bool,
    ) -> anyhow::Result<UnlinkedSetup> {
        if !root.join(".setup").try_exists()? {
            return Ok(UnlinkedSetup::Nothing);
        }
        let session = match session::Session::load(root).await {
            Ok(Some(session)) => session,
            Ok(None) => return Ok(UnlinkedSetup::Nothing),
            Err(error) => {
                tracing::warn!(?error, "pending setup left as is: its record can't be read");
                return Ok(UnlinkedSetup::Nothing);
            }
        };
        let repair = match session.producer {
            session::Producer::Change => false,
            session::Producer::Repair => true,
            _ => return Ok(UnlinkedSetup::Nothing),
        };
        if session.kind != session::Kind::Pack
            || !session.owned_by(instance_id)
            // Its pack is installed and recorded; only the game is left.
            || session.phase == session::Phase::Committed
        {
            return Ok(UnlinkedSetup::Nothing);
        }
        if session.cancel_refusal(root, current, busy)?.is_none() {
            self.retire_unapplied_setup(instance_id, root, &session.owner()?)
                .await?;
            return Ok(UnlinkedSetup::Cancelled);
        }
        let what = if repair { "repair" } else { "update" };
        Ok(UnlinkedSetup::MustFinish(if busy {
            format!("This modpack's {what} is still running. Wait for it to finish, then unpair.")
        } else if session.interrupted(root) {
            format!("This modpack's {what} is half applied. Press Play to finish it, then unpair.")
        } else {
            format!(
                "This modpack's {what} has to finish first. Press Play to finish it, then unpair."
            )
        }))
    }

    /// Retires `owner`'s pending setup, which changed no installed content,
    /// so the instance is back on its installed version. Requires the
    /// instance gate, and a setup that can be cancelled (see
    /// [`session::Session::cancel_refusal`]).
    async fn retire_unapplied_setup(
        self,
        instance_id: InstanceId,
        root: &Path,
        owner: &session::Owner,
    ) -> anyhow::Result<()> {
        let session = session::Session::require(root, owner).await?;
        let temporary = root.join("tmp-packinfo.json");
        if temporary.try_exists()? {
            let target = session.target.as_ref().ok_or_else(|| {
                SetupFailure::Cancel.report("unbound temporary record prevents cancellation")
            })?;
            let info = packinfo::parse_packinfo(&tokio::fs::read_to_string(&temporary).await?)?;
            if session::binding(&info, session.original_options.as_ref())?.0 != target.digest {
                bail!(
                    SetupFailure::Cancel
                        .report("temporary record belongs to a different target; preserve setup")
                );
            }
            tokio::fs::rename(&temporary, root.join(".setup/cancelled-target.json")).await?;
        }
        // Renaming keeps the files and puts the instance back on a plain launch
        // of its installed version, with no download or config rewrite.
        let retained = session::retire(root, &owner.operation).await?;
        // A cancellable setup never changed installed content, so its downloads
        // are not needed; its records stay.
        if let Err(error) = session::trim_retired(&retained).await {
            tracing::warn!(?error, "cancelled setup payload kept");
        }
        self.app.invalidate(
            crate::api::keys::instance::GET_PENDING_SETUP,
            Some(instance_id.0.into()),
        );
        self.app
            .invalidate(crate::api::keys::instance::GET_REPAIR_PREVIEW, None);
        self.app.invalidate(
            crate::api::keys::instance::INSTANCE_DETAILS,
            Some(instance_id.0.into()),
        );
        Ok(())
    }

    /// What [`repair_modpack`](Self::repair_modpack) would do, offline and
    /// without writing: plans both `re_enable_disabled` settings against the
    /// recorded `packinfo.json` and lists duplicate mods. A real repair
    /// downloads the pack again, so it can find damage the preview did not.
    pub async fn repair_preview(self, instance_id: InstanceId) -> anyhow::Result<RepairPreview> {
        let _operation = self.lock_instance(instance_id).await;
        // A pending setup that may have changed installed files, or whose repair
        // installs another pack, would make this plan differ from what Repair
        // does. Every other one is replaced by this plan.
        if self
            .pending_setup_owned(instance_id)
            .await?
            .preview_withheld
        {
            bail!(
                "This modpack's last install or update stopped while changing its files, so what Repair will change can't be listed. Repair reinstalls the modpack from a fresh download; your worlds are kept."
            );
        }

        let instances = self.instances.read().await;
        let instance = instances
            .get(&instance_id)
            .ok_or(InvalidInstanceIdError(instance_id))?;
        let shortpath = instance.shortpath.clone();
        let context = instance
            .data()?
            .config
            .modpack
            .as_ref()
            .map(|p| PackProofContext::from(&p.modpack));
        drop(instances);

        // Cloned out so the lock isn't held across the slow disk walk.
        let origin_results = self.origin_checks.read().await.get(&instance_id).cloned();

        let runtime_path = self.app.settings_manager().runtime_path.clone();
        let instance_path = runtime_path.get_instances().get_instance_path(&shortpath);
        let instance_root = instance_path.get_root();
        let data_path = instance_path.get_data_path();

        // A damaged record previews as no record does: Repair replaces it.
        let recorded = packinfo::Installed::read(&instance_root).await?.usable();

        // Duplicate mods don't depend on packinfo, so an instance without one
        // still gets the list.
        let mods = mfcdb::get_instance_mods_full(&self.app.db, instance_id.0).await?;
        let candidates: Vec<DuplicateCandidate> = mods
            .into_iter()
            .map(|m| DuplicateCandidate {
                modid: m.modid,
                enabled: m.enabled,
                addon_type: AddonType::from_db_string(&m.addon_type).unwrap_or(AddonType::Mods),
                filename: m.filename,
            })
            .collect();
        let duplicates = group_duplicates(&candidates, recorded.as_ref(), &instance_path);

        let Some(recorded) = recorded else {
            return Ok(RepairPreview {
                has_packinfo: false,
                with_re_enable: RepairPlanVariant::default(),
                without_re_enable: RepairPlanVariant::default(),
                untracked: Vec::new(),
                duplicates,
            });
        };

        let universe: BTreeSet<String> = recorded.files.keys().cloned().collect();
        let disk_scan::DiskScan {
            states: disk,
            coexisting_disabled_twin_md5,
        } = disk_scan::scan_disk_state(&data_path, &universe).await?;
        // The preview stages nothing, so every target path counts as staged.
        let staged: HashSet<String> = universe.iter().cloned().collect();
        // The planner and the untracked walk both need it, as in
        // `process_modpack_staging`.
        let fs_case_insensitive = disk_scan::probe_case_insensitive(&data_path).await;

        // `plan` doesn't touch the disk, so running it twice is cheap next to the
        // scan.
        let plan_variant = |re_enable_disabled: bool| -> anyhow::Result<RepairPlanVariant> {
            let mut entries = apply_plan::plan(apply_plan::PlanInputs {
                old: Some(&recorded),
                target: &recorded,
                staged: &staged,
                disk: &disk,
                coexisting_disabled_twin_md5: &coexisting_disabled_twin_md5,
                mode: apply_plan::ApplyMode::Repair { re_enable_disabled },
                fs_case_insensitive,
            })?;
            disk_scan::protect_resolved_saves(&mut entries, &data_path, Some(&recorded));
            let counts = tally_counts(&entries);
            Ok(RepairPlanVariant { entries, counts })
        };
        let with_re_enable = plan_variant(true)?;
        let without_re_enable = plan_variant(false)?;

        let untracked = untracked_files_for_preview(
            &data_path,
            &recorded,
            origin_results.as_ref(),
            context.as_ref(),
            fs_case_insensitive,
        )
        .await?;

        Ok(RepairPreview {
            has_packinfo: true,
            with_re_enable,
            without_re_enable,
            untracked,
            duplicates,
        })
    }
}

/// What [`settle_unlinked_setup`](ManagerRef::settle_unlinked_setup) found
/// and did.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum UnlinkedSetup {
    /// No update or repair of the pack is pending.
    Nothing,
    /// One that had changed nothing was cancelled; what is installed stays.
    Cancelled,
    /// One that only finishing is safe for. Says so, for an Unpair it stops.
    MustFinish(String),
}

#[derive(specta::Type, Serialize, Debug, Clone)]
pub struct PendingSetupStatus {
    pub pending: bool,
    pub operation: Option<String>,
    /// The pack version the pending setup started from and the one it
    /// installs, by platform id, for diagnostics and tests (the dialog uses
    /// `repair_version`).
    pub installed_version: Option<String>,
    pub pending_version: Option<String>,
    pub can_cancel: bool,
    /// Why it can't be cancelled; the refusal `cancel_pending_setup` gives.
    pub reason: Option<String>,
    /// The pack version Repair installs: the configured one, or the one a
    /// pending setup that stopped while applying was installing.
    pub repair_version: Option<String>,
    /// The pending setup may have changed installed files (or Repair installs
    /// another pack than the configured one), so the repair preview, which
    /// plans the configured pack over its installed record, is withheld.
    pub preview_withheld: bool,
    /// Play continues the pending setup, so the dialog offers to resume it.
    pub can_resume: bool,
    /// The instance is being prepared, launched, run or deleted, so Repair
    /// (and Cancel or Resume) must wait until it stops.
    pub busy: bool,
    /// What a Repair confirmed against this status sends back unchanged as
    /// `expected_pending`: the pending operation this instance owns, `legacy`
    /// for any other pending setup, or nothing when none is pending. The
    /// repair is refused when the pending setup no longer matches it.
    pub discard_token: Option<String>,
}

/// What a Repair does with a pending setup (see
/// [`ManagerRef::repair_modpack`](ManagerRef::repair_modpack)).
#[derive(Debug, Clone)]
struct PendingRepair {
    /// Its retired label: its operation, or `legacy` without a readable record.
    label: String,
    /// The pack Repair installs instead of the configured one.
    target: Option<Modpack>,
    /// It may have changed installed content, or continues a setup that may
    /// have (see [`session::Session::interrupted`]), or Repair installs
    /// another pack than the configured one.
    interrupted: bool,
    /// Its payload stays once it is retired (see
    /// [`session::Replaced::keep_payload`]).
    keep_payload: bool,
    /// What it would have told the user once it succeeded (see
    /// [`session::Request::warnings`]).
    warnings: Vec<crate::domain::vtask::TaskWarning>,
}

/// Identity of the installed pack whose preview was reviewed.
#[derive(specta::Type, Serialize, Deserialize, Debug, Clone, PartialEq, Eq)]
pub struct PackProofContext {
    pub platform: String,
    pub project_id: String,
    pub version_id: String,
}
impl From<&Modpack> for PackProofContext {
    fn from(pack: &Modpack) -> Self {
        match pack {
            Modpack::Modrinth(p) => Self {
                platform: "modrinth".into(),
                project_id: p.project_id.clone(),
                version_id: p.version_id.clone(),
            },
            Modpack::Curseforge(p) => Self {
                platform: "curseforge".into(),
                project_id: p.project_id.to_string(),
                version_id: p.file_id.to_string(),
            },
        }
    }
}

/// Frozen at selection, including manual choices. Never refresh its hash
/// at submission or while resuming a persisted repair.
#[derive(specta::Type, Serialize, Deserialize, Debug, Clone, PartialEq, Eq)]
pub struct CleanupSelection {
    pub path: String,
    pub sha512: String,
    pub context: PackProofContext,
    pub proven: bool,
}

pub(crate) fn validate_cleanup_selections(
    selections: &[CleanupSelection],
    context: &PackProofContext,
    origin: Option<&origin_check::OriginResults>,
) -> anyhow::Result<()> {
    let mut seen = HashSet::new();
    for selection in selections {
        let mut hash = [0u8; 64];
        if normalize_cleanup_path(&selection.path).as_ref() != Some(&selection.path)
            || !seen.insert(&selection.path)
            || &selection.context != context
            || hex::decode_to_slice(&selection.sha512, &mut hash).is_err()
        {
            bail!(SetupFailure::RepairChanged.report(format_args!(
                "invalid or obsolete repair cleanup selection for {}",
                selection.path
            )));
        }
        if selection.proven
            && !matches!(
                origin_verdict_for(origin, &selection.path, &hash, Some(context)),
                Some(OriginVerdict::ShippedIn { .. })
            )
        {
            bail!(SetupFailure::RepairChanged.report(format_args!(
                "repair origin proof no longer applies to {}",
                selection.path
            )));
        }
    }
    Ok(())
}

pub(crate) fn create_cleanup_batch(root: &Path) -> anyhow::Result<String> {
    let recovery = root.join(".repair-recovery");
    match std::fs::create_dir(&recovery) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
            let metadata = std::fs::symlink_metadata(&recovery)?;
            if !metadata.is_dir() || metadata.file_type().is_symlink() {
                bail!("repair recovery root is not a plain directory");
            }
        }
        Err(e) => return Err(e.into()),
    }
    let batch = tempfile::Builder::new()
        .prefix("cleanup-")
        .tempdir_in(&recovery)?
        .keep();
    Ok(batch.file_name().unwrap().to_string_lossy().into_owned())
}

/// Body of the `.setup/repair` marker `repair_modpack` writes. Its presence
/// (checked by `run/modpack.rs::process_modpack`) makes staging a repair; a
/// `.setup` without it (including one from an older version) is a version
/// change.
#[derive(Serialize, Deserialize, Default, Debug, Clone, PartialEq, Eq)]
pub struct RepairMarkerFile {
    pub re_enable_disabled: bool,
    /// Packinfo-style keys the user ticked for removal in the preview.
    #[serde(default)]
    pub cleanup_paths: Vec<String>,
    #[serde(default)]
    pub cleanup_selections: Vec<CleanupSelection>,
    /// Relative storage folder for this cleanup.
    #[serde(default)]
    pub cleanup_batch: Option<String>,
}

/// Normalizes one `RepairMarkerFile::cleanup_paths` entry, or `None` when it
/// could escape the instance (`.`, `..`, a second root, a drive prefix), is a
/// bare `/` or lies under `/saves`. Callers still check the pack tracks it.
pub fn normalize_cleanup_path(path: &str) -> Option<String> {
    let normalized = normalize_pack_path(path)?;
    if apply_plan::is_saves_path(&normalized) {
        return None;
    }

    Some(normalized)
}

/// [`normalize_cleanup_path`] without the `/saves` refusal, for paths a pack
/// itself ships: a CurseForge world addon or a pack's `saves` overrides stage
/// a world the apply creates (the planner still never changes an existing
/// save).
pub fn normalize_pack_path(path: &str) -> Option<String> {
    if !path.starts_with('/') {
        return None;
    }

    let mut parts = Vec::new();
    for component in Path::new(&path[1..]).components() {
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

#[derive(Serialize, Deserialize)]
#[serde(tag = "platform")]
pub enum PackVersionFile {
    Curseforge {
        project_id: u32,
        file_id: u32,
    },
    Modrinth {
        project_id: String,
        version_id: String,
    },
}

impl From<Modpack> for PackVersionFile {
    fn from(value: Modpack) -> Self {
        match value {
            Modpack::Curseforge(CurseforgeModpack {
                project_id,
                file_id,
            }) => Self::Curseforge {
                project_id,
                file_id,
            },
            Modpack::Modrinth(ModrinthModpack {
                project_id,
                version_id,
            }) => Self::Modrinth {
                project_id,
                version_id,
            },
        }
    }
}

impl From<PackVersionFile> for Modpack {
    fn from(value: PackVersionFile) -> Self {
        match value {
            PackVersionFile::Curseforge {
                project_id,
                file_id,
            } => Self::Curseforge(CurseforgeModpack {
                project_id,
                file_id,
            }),
            PackVersionFile::Modrinth {
                project_id,
                version_id,
            } => Self::Modrinth(ModrinthModpack {
                project_id,
                version_id,
            }),
        }
    }
}

/// Result of [`ManagerRef::repair_preview`], turned into `FERepairPreview`
/// (`api/instance/mod.rs`). `with_re_enable` and `without_re_enable` are the
/// two plans over one disk scan; the other fields don't depend on the flag.
#[derive(Debug)]
pub struct RepairPreview {
    pub has_packinfo: bool,
    pub with_re_enable: RepairPlanVariant,
    pub without_re_enable: RepairPlanVariant,
    pub untracked: Vec<UntrackedFile>,
    pub duplicates: Vec<DuplicateGroup>,
}

/// The [`apply_plan::plan`] output for one `re_enable_disabled` setting.
#[derive(Debug, Default)]
pub struct RepairPlanVariant {
    /// Sorted by path.
    pub entries: Vec<apply_plan::PlanEntry>,
    pub counts: RepairCounts,
}

/// Per-bucket tallies over the entries (see [`tally_counts`]).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct RepairCounts {
    pub restore_modified: u32,
    pub restore_deleted: u32,
    pub unchanged: u32,
    pub disabled_kept: u32,
    pub re_enabled: u32,
    pub stale_dropped: u32,
    pub saves_skipped: u32,
}

/// One file [`untracked_files_for_preview`] found on disk that no packinfo
/// key names literally.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UntrackedFile {
    pub path: String,
    pub size: u64,
    pub label: UntrackedLabel,
    /// Whether [`walk_untracked_files`] would remove this path if ticked.
    /// Always `true` for [`UntrackedLabel::Unknown`]. A
    /// [`UntrackedLabel::DisabledPackFile`] is deletable only beside its enabled
    /// copy (see [`is_coexisting_disabled_twin`]), never as a tracked path's
    /// only file.
    pub deletable: bool,
    pub origin: Option<OriginVerdict>,
    pub selection: Option<CleanupSelection>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UntrackedLabel {
    Unknown,
    DisabledPackFile,
}

/// Which pack version shipped an untracked file, from the origin checker
/// (see [`origin_verdict_for`]).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OriginVerdict {
    ShippedIn {
        version_name: String,
        version_id: String,
    },
    CurrentVersion,
    Incomplete,
    Unknown,
}

/// Enabled mod files that share a modid (see [`group_duplicates`]).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DuplicateGroup {
    pub modid: String,
    pub files: Vec<DuplicateSide>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DuplicateSide {
    pub path: String,
    pub pack_owned: bool,
}

/// A key's top-level folder, used to limit the walk to folders the pack
/// uses: `"mods"` for `/mods/a.jar`. Root files (`/options.txt`) map to "",
/// so one tracked root file lets the walk list every root file, as one
/// tracked file under `/mods` lets it list all of `/mods`.
fn top_level_segment(key: &str) -> &str {
    let rest = key.strip_prefix('/').unwrap_or(key);
    rest.split_once('/').map_or("", |(dir, _)| dir)
}

/// The top-level folders (see [`top_level_segment`]) `target` and `old`
/// use. The untracked walks only look there, so logs, crash reports and
/// screenshots are never listed. A pack with no files yields an empty walk.
fn top_level_segments(
    target: &packinfo::PackInfo,
    old: Option<&packinfo::PackInfo>,
) -> HashSet<String> {
    target
        .files
        .keys()
        .chain(old.into_iter().flat_map(|o| o.files.keys()))
        .map(|k| top_level_segment(k).to_string())
        .collect()
}

/// True if `key` (untracked, ending in `.disabled`) has its enabled spelling
/// in the same walk too. Such a twin is a stale leftover and safe to remove;
/// a disabled file that is a tracked path's only copy belongs to the planner.
fn is_coexisting_disabled_twin(key: &str, all_files: &HashMap<String, PathBuf>) -> bool {
    key.strip_suffix(".disabled")
        .is_some_and(|bare| all_files.contains_key(bare))
}

/// Walks `instance_data` once and maps every file's walked key to its real
/// path, skipping `/saves`, `/.install_audit` and top-level entries not in
/// `allowed_top_level`. A walk error is logged and ends the walk early.
pub async fn walk_data_files(
    instance_data: &Path,
    allowed_top_level: &HashSet<String>,
) -> HashMap<String, PathBuf> {
    let mut files = HashMap::new();

    let mut walker = match NormalizedWalkdir::new(instance_data) {
        Ok(w) => w,
        Err(e) => {
            tracing::warn!("failed to walk instance data dir {instance_data:?}: {e}");
            return files;
        }
    };

    loop {
        let entry = match walker.next() {
            Ok(Some(entry)) => entry,
            Ok(None) => break,
            Err(e) => {
                tracing::warn!("failed to walk instance data dir {instance_data:?}: {e}");
                break;
            }
        };
        if entry.is_dir {
            continue;
        }

        let key = entry.relative_path.to_string();
        if apply_plan::is_saves_path(&key)
            || disk_scan::resolves_into_saves(instance_data, &entry.entry.path())
            || key.starts_with("/.install_audit")
        {
            continue;
        }
        if !allowed_top_level.contains(top_level_segment(&key)) {
            continue;
        }

        files.insert(key, entry.entry.path());
    }

    files
}

/// The files a cleanup request may remove, keyed by walked spelling: all but
/// those `old` or `target` tracks (or a case variant on a case-insensitive
/// disk). A tracked path's `.disabled` copy is in only beside its enabled copy.
pub async fn walk_untracked_files(
    instance_data: &Path,
    old_packinfo: Option<&packinfo::PackInfo>,
    target_packinfo: &packinfo::PackInfo,
    fs_case_insensitive: bool,
) -> HashMap<String, PathBuf> {
    let all_files = walk_packinfo_scoped_files(instance_data, target_packinfo, old_packinfo).await;

    // Only needed when the filesystem folds case.
    let folded = if fs_case_insensitive {
        fold_tracked_keys(target_packinfo, old_packinfo)
    } else {
        HashMap::new()
    };

    all_files
        .iter()
        .filter(|(key, _)| {
            let raw_tracked = target_packinfo.files.contains_key(key.as_str())
                || old_packinfo.is_some_and(|p| p.files.contains_key(key.as_str()));
            if raw_tracked {
                return false;
            }
            if fs_case_insensitive && folded.contains_key(&key.to_ascii_lowercase()) {
                return false;
            }

            let bare_tracked = key.strip_suffix(".disabled").is_some_and(|k| {
                target_packinfo.files.contains_key(k)
                    || old_packinfo.is_some_and(|p| p.files.contains_key(k))
                    || (fs_case_insensitive && folded.contains_key(&k.to_ascii_lowercase()))
            });
            if bare_tracked {
                return is_coexisting_disabled_twin(key, &all_files);
            }

            true
        })
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect()
}

/// ASCII case fold of every key `target` (and `old`) tracks, mapped to the
/// original. ASCII only: NTFS and APFS fold differently from Unicode (for
/// example Turkish İ), and pack paths are ASCII in practice.
fn fold_tracked_keys<'a>(
    target: &'a packinfo::PackInfo,
    old: Option<&'a packinfo::PackInfo>,
) -> HashMap<String, &'a str> {
    target
        .files
        .keys()
        .chain(old.into_iter().flat_map(|p| p.files.keys()))
        .map(|k| (k.to_ascii_lowercase(), k.as_str()))
        .collect()
}

/// Walks the top-level folders `packinfo` (and `old`) use and returns every
/// file there, tracked and untracked, by walked key. Tracked files stay in:
/// [`untracked_files_for_preview`] needs them to tell a stale disabled twin
/// from a tracked path's only copy. Callers that want only untracked files
/// (such as [`origin_check::run_check_pack_origin`](origin_check)) filter.
async fn walk_packinfo_scoped_files(
    instance_data: &Path,
    packinfo: &packinfo::PackInfo,
    old: Option<&packinfo::PackInfo>,
) -> HashMap<String, PathBuf> {
    let allowed = top_level_segments(packinfo, old);
    walk_data_files(instance_data, &allowed).await
}

/// Builds [`RepairPreview::untracked`]: every walked file whose key is not
/// a `packinfo` key (or a case variant of one when `fs_case_insensitive`).
/// A `.disabled` file of a tracked path is listed as
/// [`UntrackedLabel::DisabledPackFile`], with `deletable` as
/// [`walk_untracked_files`] decides. `origin_results` is the last
/// [`origin_check::check_pack_origin`](InstanceManager) result, if any.
async fn untracked_files_for_preview(
    instance_data: &Path,
    packinfo: &packinfo::PackInfo,
    origin_results: Option<&origin_check::OriginResults>,
    context: Option<&PackProofContext>,
    fs_case_insensitive: bool,
) -> anyhow::Result<Vec<UntrackedFile>> {
    // old == target == packinfo for a preview, so its keys cover the union.
    let all_files = walk_packinfo_scoped_files(instance_data, packinfo, None).await;

    // Only needed when the filesystem folds case.
    let folded = if fs_case_insensitive {
        fold_tracked_keys(packinfo, None)
    } else {
        HashMap::new()
    };

    let mut untracked = Vec::new();

    for (key, path) in &all_files {
        if packinfo.files.contains_key(key) {
            continue;
        }
        if fs_case_insensitive && folded.contains_key(&key.to_ascii_lowercase()) {
            continue;
        }

        let (label, deletable) = match key.strip_suffix(".disabled") {
            Some(bare)
                if packinfo.files.contains_key(bare)
                    || (fs_case_insensitive && folded.contains_key(&bare.to_ascii_lowercase())) =>
            {
                (
                    UntrackedLabel::DisabledPackFile,
                    is_coexisting_disabled_twin(key, &all_files),
                )
            }
            _ => (UntrackedLabel::Unknown, true),
        };

        let size = tokio::fs::metadata(path).await?.len();
        let hash = origin_check::hash_file_sha512(path).await.ok();
        let origin = hash
            .as_ref()
            .and_then(|hash| origin_verdict_for(origin_results, key, hash, context));
        let selection = context
            .zip(hash)
            .filter(|_| deletable && origin != Some(OriginVerdict::CurrentVersion))
            .map(|(context, hash)| CleanupSelection {
                path: key.clone(),
                sha512: hex::encode(hash),
                context: context.clone(),
                proven: matches!(origin, Some(OriginVerdict::ShippedIn { .. })),
            });

        untracked.push(UntrackedFile {
            path: key.clone(),
            size,
            label,
            deletable,
            origin,
            selection,
        });
    }

    untracked.sort_by(|a, b| a.path.cmp(&b.path));

    Ok(untracked)
}

/// The cached origin verdict for an untracked file. `None` when no check
/// has run, or the last one gave this path no verdict (it appeared later,
/// or the run failed first).
fn origin_verdict_for(
    results: Option<&origin_check::OriginResults>,
    path: &str,
    hash: &[u8; 64],
    context: Option<&PackProofContext>,
) -> Option<OriginVerdict> {
    let results = results?;
    if context.is_none()
        || results.context.as_ref() != context
        || results.checked_hashes.get(path) != Some(hash)
    {
        return None;
    }
    results.verdicts.get(path).cloned()
}

/// Tallies [`RepairPreview::counts`] from each entry's `(action, reason)`.
/// Each bucket is one pair the [`Repair`](apply_plan::ApplyMode::Repair)
/// planner produces; any other pair (only a version change makes them) is
/// not counted.
fn tally_counts(entries: &[apply_plan::PlanEntry]) -> RepairCounts {
    use apply_plan::{PlanAction::*, PlanReason::*};

    let mut counts = RepairCounts::default();

    for entry in entries {
        match (&entry.action, &entry.reason) {
            (Replace, RepairOverwrote { .. }) | (ReplaceDisabled, RepairOverwrote { .. }) => {
                counts.restore_modified += 1
            }
            (Create, RepairRestored) => counts.restore_deleted += 1,
            (Keep, Unchanged) => counts.unchanged += 1,
            (Keep, DisabledByUser) => counts.disabled_kept += 1,
            (ReEnable, _) => counts.re_enabled += 1,
            (Delete, _) => counts.stale_dropped += 1,
            (Keep, InSaveFolder) => counts.saves_skipped += 1,
            _ => {}
        }
    }

    counts
}

/// The fields [`group_duplicates`] needs, so tests need not build a whole
/// [`carbon_repos::repos::mod_file_cache::ModFullRow`].
#[derive(Debug, Clone)]
struct DuplicateCandidate {
    modid: Option<String>,
    enabled: bool,
    addon_type: AddonType,
    filename: String,
}

/// Groups enabled candidates by modid; a group of two or more is a
/// duplicate. `path` is rebuilt as `/<folder>/<filename>` from the addon
/// type's real folder name (`shaderpacks`, not `shaders`; see
/// [`AddonType::get_folder_path`]), so `pack_owned` can look it up in
/// `packinfo`.
fn group_duplicates(
    candidates: &[DuplicateCandidate],
    packinfo: Option<&packinfo::PackInfo>,
    instance_path: &InstancePath,
) -> Vec<DuplicateGroup> {
    let mut by_modid: HashMap<&str, Vec<&DuplicateCandidate>> = HashMap::new();
    for candidate in candidates {
        if !candidate.enabled {
            continue;
        }
        if let Some(modid) = &candidate.modid {
            by_modid.entry(modid.as_str()).or_default().push(candidate);
        }
    }

    let mut groups: Vec<DuplicateGroup> = by_modid
        .into_iter()
        .filter(|(_, members)| members.len() > 1)
        .map(|(modid, members)| {
            let mut files: Vec<DuplicateSide> = members
                .into_iter()
                .map(|candidate| {
                    let folder_name = candidate
                        .addon_type
                        .get_folder_path(instance_path)
                        .file_name()
                        .and_then(|n| n.to_str())
                        .map(|s| s.to_string())
                        .unwrap_or_else(|| candidate.addon_type.to_db_string().to_string());
                    let path = format!("/{folder_name}/{}", candidate.filename);
                    let pack_owned = packinfo.is_some_and(|p| p.files.contains_key(&path));

                    DuplicateSide { path, pack_owned }
                })
                .collect();
            files.sort_by(|a, b| a.path.cmp(&b.path));

            DuplicateGroup {
                modid: modid.to_string(),
                files,
            }
        })
        .collect();

    groups.sort_by(|a, b| a.modid.cmp(&b.modid));
    groups
}

#[cfg(test)]
mod tests {
    use super::apply_plan::{PlanAction, PlanEntry, PlanReason};
    use super::packinfo::{self, FileHashes, PackInfo};
    use super::{
        AddonType, DuplicateCandidate, RepairCounts, RepairMarkerFile, UntrackedLabel,
        group_duplicates, normalize_cleanup_path, normalize_pack_path, tally_counts,
        untracked_files_for_preview, walk_untracked_files,
    };
    use carbon_rt_path::InstancePath;
    use std::collections::HashMap;
    use std::path::PathBuf;

    /// One request ending leaves the other's check stoppable.
    #[test]
    fn version_change_check_ending_only_removes_its_own_entry() {
        use super::{InstanceId, VersionChangeCheck, VersionChangeChecks};
        use tokio_util::sync::CancellationToken;
        let checks = VersionChangeChecks::new();
        let id = InstanceId(7);
        let (first, second) = (CancellationToken::new(), CancellationToken::new());
        let first_check = VersionChangeCheck::begin(&checks, id, &first);
        let second_check = VersionChangeCheck::begin(&checks, id, &second);
        drop(second_check);
        assert_eq!(checks.get(&id).unwrap().len(), 1);
        checks.get(&id).unwrap()[0].cancel();
        assert!(first.is_cancelled());
        assert!(!second.is_cancelled());
        drop(first_check);
        assert!(!checks.contains_key(&id));
    }

    // normalize_cleanup_path

    #[test]
    fn accepts_and_normalizes_a_well_formed_path() {
        assert_eq!(
            normalize_cleanup_path("/mods/leftover.jar"),
            Some("/mods/leftover.jar".to_string())
        );
    }

    #[test]
    fn accepts_a_filename_that_merely_contains_a_dotdot_substring() {
        // ".." counts only as a whole component: "foo..bar.jar" is a normal
        // file name.
        assert_eq!(
            normalize_cleanup_path("/mods/foo..bar.jar"),
            Some("/mods/foo..bar.jar".to_string())
        );
    }

    #[test]
    fn rejects_a_path_missing_the_leading_slash() {
        assert_eq!(normalize_cleanup_path("mods/relative.jar"), None);
    }

    #[test]
    fn rejects_a_bare_root() {
        assert_eq!(normalize_cleanup_path("/"), None);
    }

    #[test]
    fn rejects_a_curdir_component() {
        assert_eq!(normalize_cleanup_path("/./mods/tracked.jar"), None);
    }

    #[test]
    fn rejects_a_parentdir_component() {
        assert_eq!(normalize_cleanup_path("/mods/../etc/passwd"), None);
    }

    #[test]
    fn rejects_a_smuggled_second_root() {
        // Stripping one '/' from "//etc/passwd" leaves an absolute path, which
        // `Path::join` would let replace the instance folder.
        assert_eq!(normalize_cleanup_path("//etc/passwd"), None);
    }

    #[test]
    fn rejects_a_saves_prefixed_path() {
        assert_eq!(normalize_cleanup_path("/saves/world/level.dat"), None);
    }

    #[test]
    fn rejects_a_curdir_path_that_would_otherwise_land_under_saves() {
        // Rejected as an invalid component, before the /saves check.
        assert_eq!(normalize_cleanup_path("/./saves/world/level.dat"), None);
    }

    #[test]
    fn pack_paths_keep_saves_and_still_refuse_traversal() {
        assert_eq!(
            normalize_pack_path("/saves/world/level.dat"),
            Some("/saves/world/level.dat".to_string())
        );
        assert_eq!(normalize_pack_path("/saves/../mods/a.jar"), None);
        assert_eq!(normalize_pack_path("//etc/passwd"), None);
        assert_eq!(normalize_pack_path("/"), None);
    }

    // RepairMarkerFile

    #[test]
    fn repair_marker_file_round_trips_through_json() {
        let marker = RepairMarkerFile {
            re_enable_disabled: true,
            cleanup_paths: vec![
                "/mods/leftover.jar".to_string(),
                "/config/old.cfg".to_string(),
            ],
            ..Default::default()
        };

        let text = serde_json::to_string(&marker).expect("marker must serialize");
        let parsed: RepairMarkerFile =
            serde_json::from_str(&text).expect("marker must deserialize");

        assert_eq!(parsed, marker);
    }

    #[test]
    fn repair_marker_file_default_matches_the_repair_modpack_placeholder_args() {
        // `Default` matches what `RepairModpack/index.tsx` sends with nothing
        // chosen.
        let marker = RepairMarkerFile::default();
        assert_eq!(marker.re_enable_disabled, false);
        assert!(marker.cleanup_paths.is_empty());
    }

    // untracked_files_for_preview

    #[tokio::test]
    async fn untracked_files_for_preview_labels_unknown_vs_coexisting_disabled_pack_file_and_excludes_saves()
     {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path();
        std::fs::create_dir_all(data.join("mods")).unwrap();
        // The tracked copy: never untracked.
        std::fs::write(data.join("mods/tracked.jar"), b"tracked-bytes").unwrap();
        // A stale `.disabled` twin beside it: untracked, DisabledPackFile, and
        // deletable (unlike a twin that is the only copy, tested below).
        std::fs::write(data.join("mods/tracked.jar.disabled"), b"stale-twin-bytes").unwrap();
        // A file the packinfo doesn't know: Unknown, deletable.
        std::fs::write(data.join("mods/mystery.jar"), b"mystery-bytes").unwrap();
        // Never listed, tracked or not.
        std::fs::create_dir_all(data.join("saves/world")).unwrap();
        std::fs::write(data.join("saves/world/level.dat"), b"save-bytes").unwrap();

        let mut files = HashMap::new();
        files.insert(
            "/mods/tracked.jar".to_string(),
            FileHashes {
                sha512: [1; 64],
                md5: [1; 16],
            },
        );
        let packinfo = PackInfo { files };

        let result = untracked_files_for_preview(data, &packinfo, None, None, false)
            .await
            .expect("walking a real temp dir must not fail");

        let by_path: HashMap<&str, &super::UntrackedFile> =
            result.iter().map(|f| (f.path.as_str(), f)).collect();

        assert!(
            !by_path.contains_key("/mods/tracked.jar"),
            "a live tracked file must never appear as untracked, got {result:?}"
        );
        let twin = by_path
            .get("/mods/tracked.jar.disabled")
            .expect("stale disabled twin must be listed");
        assert_eq!(twin.label, UntrackedLabel::DisabledPackFile);
        assert!(
            twin.deletable,
            "a twin COEXISTING beside its live enabled copy is a stale leftover and must be deletable"
        );
        let mystery = by_path
            .get("/mods/mystery.jar")
            .expect("unrelated file must be listed");
        assert_eq!(mystery.label, UntrackedLabel::Unknown);
        assert!(mystery.deletable, "an Unknown row is always deletable");
        assert!(
            !by_path.keys().any(|k| k.starts_with("/saves")),
            "saves must be excluded entirely, got {result:?}"
        );
    }

    #[tokio::test]
    async fn untracked_files_for_preview_marks_a_sole_disabled_twin_not_deletable() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path();
        std::fs::create_dir_all(data.join("mods")).unwrap();
        // Only the disabled spelling exists: the tracked path's only copy, not
        // a stale leftover.
        std::fs::write(data.join("mods/tracked.jar.disabled"), b"sole-twin-bytes").unwrap();

        let mut files = HashMap::new();
        files.insert(
            "/mods/tracked.jar".to_string(),
            FileHashes {
                sha512: [1; 64],
                md5: [1; 16],
            },
        );
        let packinfo = PackInfo { files };

        let result = untracked_files_for_preview(data, &packinfo, None, None, false)
            .await
            .expect("walking a real temp dir must not fail");

        let twin = result
            .iter()
            .find(|f| f.path == "/mods/tracked.jar.disabled")
            .expect("the sole twin must still be listed (labeled, just not deletable)");
        assert_eq!(twin.label, UntrackedLabel::DisabledPackFile);
        assert!(
            !twin.deletable,
            "a tracked path's SOLE on-disk representation must never be reported deletable"
        );
    }

    #[tokio::test]
    async fn untracked_files_for_preview_never_walks_a_directory_the_pack_never_references() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path();
        std::fs::create_dir_all(data.join("mods")).unwrap();
        std::fs::write(data.join("mods/tracked.jar"), b"tracked-bytes").unwrap();
        std::fs::write(data.join("mods/mystery.jar"), b"mystery-bytes").unwrap();
        // Folders no pack tracks, which every played instance has.
        std::fs::create_dir_all(data.join("logs")).unwrap();
        std::fs::write(data.join("logs/latest.log"), b"log-bytes").unwrap();
        std::fs::create_dir_all(data.join("crash-reports")).unwrap();
        std::fs::write(data.join("crash-reports/crash-1.txt"), b"crash-bytes").unwrap();
        std::fs::create_dir_all(data.join("screenshots")).unwrap();
        std::fs::write(data.join("screenshots/2026-08-07_1.png"), b"png-bytes").unwrap();

        let mut files = HashMap::new();
        files.insert(
            "/mods/tracked.jar".to_string(),
            FileHashes {
                sha512: [1; 64],
                md5: [1; 16],
            },
        );
        let packinfo = PackInfo { files };

        let result = untracked_files_for_preview(data, &packinfo, None, None, false)
            .await
            .expect("walking a real temp dir must not fail");

        assert_eq!(
            result.iter().map(|f| f.path.as_str()).collect::<Vec<_>>(),
            vec!["/mods/mystery.jar"],
            "only the untracked file under an ALLOWED (packinfo-referenced) \
             directory may appear; logs/crash-reports/screenshots must never \
             surface, got {result:?}"
        );
    }

    // Case variants: packinfo tracks `/mods/Foo.jar` and the disk has
    // `/mods/foo.jar`, one file on a case-insensitive filesystem. It must not
    // be listed as untracked, nor as deletable.

    #[tokio::test]
    async fn walk_untracked_files_case_variant_of_tracked_path_is_not_listed_when_insensitive() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path();
        std::fs::create_dir_all(data.join("mods")).unwrap();
        std::fs::write(data.join("mods/foo.jar"), b"tracked-bytes").unwrap();

        let target = PackInfo {
            files: HashMap::from([(
                "/mods/Foo.jar".to_string(),
                FileHashes {
                    sha512: [1; 64],
                    md5: [1; 16],
                },
            )]),
        };

        let result = walk_untracked_files(data, None, &target, true).await;

        assert!(
            !result.contains_key("/mods/foo.jar"),
            "a case-variant spelling of a tracked path must never be classified \
             untracked/deletable on a case-insensitive filesystem, got {result:?}"
        );
    }

    #[tokio::test]
    async fn walk_untracked_files_case_variant_of_tracked_path_is_listed_when_sensitive() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path();
        std::fs::create_dir_all(data.join("mods")).unwrap();
        std::fs::write(data.join("mods/foo.jar"), b"tracked-bytes").unwrap();

        let target = PackInfo {
            files: HashMap::from([(
                "/mods/Foo.jar".to_string(),
                FileHashes {
                    sha512: [1; 64],
                    md5: [1; 16],
                },
            )]),
        };

        let result = walk_untracked_files(data, None, &target, false).await;

        assert!(
            result.contains_key("/mods/foo.jar"),
            "on a case-sensitive filesystem the two spellings are genuinely \
             distinct files, so the disk spelling must be listed untracked, \
             got {result:?}"
        );
    }

    #[tokio::test]
    async fn untracked_files_for_preview_case_variant_of_tracked_path_is_excluded_when_insensitive()
    {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path();
        std::fs::create_dir_all(data.join("mods")).unwrap();
        std::fs::write(data.join("mods/foo.jar"), b"tracked-bytes").unwrap();

        let packinfo = PackInfo {
            files: HashMap::from([(
                "/mods/Foo.jar".to_string(),
                FileHashes {
                    sha512: [1; 64],
                    md5: [1; 16],
                },
            )]),
        };

        let result = untracked_files_for_preview(data, &packinfo, None, None, true)
            .await
            .expect("walking a real temp dir must not fail");

        assert!(
            !result.iter().any(|f| f.path == "/mods/foo.jar"),
            "a case-variant spelling of a tracked path must not be surfaced as \
             untracked on a case-insensitive filesystem, got {result:?}"
        );
    }

    #[tokio::test]
    async fn untracked_files_for_preview_case_variant_of_tracked_path_is_listed_when_sensitive() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path();
        std::fs::create_dir_all(data.join("mods")).unwrap();
        std::fs::write(data.join("mods/foo.jar"), b"tracked-bytes").unwrap();

        let packinfo = PackInfo {
            files: HashMap::from([(
                "/mods/Foo.jar".to_string(),
                FileHashes {
                    sha512: [1; 64],
                    md5: [1; 16],
                },
            )]),
        };

        let result = untracked_files_for_preview(data, &packinfo, None, None, false)
            .await
            .expect("walking a real temp dir must not fail");

        assert!(
            result.iter().any(|f| f.path == "/mods/foo.jar"),
            "on a case-sensitive filesystem the disk spelling is a genuinely \
             distinct, untracked file, got {result:?}"
        );
    }

    // tally_counts

    #[test]
    fn tally_counts_maps_each_repair_bucket_from_hand_built_plan_entries() {
        let entries = vec![
            PlanEntry {
                path: "/mods/a.jar".to_string(),
                action: PlanAction::Replace,
                reason: PlanReason::RepairOverwrote {
                    original: [1; 16],
                    current: [2; 16],
                },
            },
            PlanEntry {
                path: "/mods/b.jar".to_string(),
                action: PlanAction::ReplaceDisabled,
                reason: PlanReason::RepairOverwrote {
                    original: [1; 16],
                    current: [2; 16],
                },
            },
            PlanEntry {
                path: "/mods/c.jar".to_string(),
                action: PlanAction::Create,
                reason: PlanReason::RepairRestored,
            },
            PlanEntry {
                path: "/mods/d.jar".to_string(),
                action: PlanAction::Keep,
                reason: PlanReason::Unchanged,
            },
            PlanEntry {
                path: "/mods/e.jar".to_string(),
                action: PlanAction::Keep,
                reason: PlanReason::DisabledByUser,
            },
            PlanEntry {
                path: "/mods/f.jar".to_string(),
                action: PlanAction::ReEnable,
                reason: PlanReason::ReEnabled,
            },
            PlanEntry {
                path: "/mods/g.jar".to_string(),
                action: PlanAction::Delete,
                reason: PlanReason::PackDropped,
            },
            PlanEntry {
                path: "/saves/world/level.dat".to_string(),
                action: PlanAction::Keep,
                reason: PlanReason::InSaveFolder,
            },
        ];

        let counts = tally_counts(&entries);

        assert_eq!(
            counts,
            RepairCounts {
                // Replace/RepairOverwrote (a.jar) + ReplaceDisabled/RepairOverwrote (b.jar)
                restore_modified: 2,
                restore_deleted: 1,
                unchanged: 1,
                disabled_kept: 1,
                re_enabled: 1,
                stale_dropped: 1,
                saves_skipped: 1,
            }
        );
    }

    #[test]
    fn tally_counts_of_empty_entries_is_all_zero() {
        assert_eq!(tally_counts(&[]), RepairCounts::default());
    }

    // group_duplicates

    #[test]
    fn group_duplicates_groups_enabled_files_sharing_a_modid_and_flags_pack_ownership() {
        let instance_path = InstancePath::new(PathBuf::from("/fake-instance"));

        let candidates = vec![
            DuplicateCandidate {
                modid: Some("jei".to_string()),
                enabled: true,
                addon_type: AddonType::Mods,
                filename: "jei-1.jar".to_string(),
            },
            DuplicateCandidate {
                modid: Some("jei".to_string()),
                enabled: true,
                addon_type: AddonType::Mods,
                filename: "jei-2.jar".to_string(),
            },
            // Disabled duplicate: must not count toward the group at all.
            DuplicateCandidate {
                modid: Some("jei".to_string()),
                enabled: false,
                addon_type: AddonType::Mods,
                filename: "jei-3-disabled.jar".to_string(),
            },
            // Only one enabled file: not a duplicate.
            DuplicateCandidate {
                modid: Some("solo".to_string()),
                enabled: true,
                addon_type: AddonType::Mods,
                filename: "solo.jar".to_string(),
            },
            // No modid at all: never grouped.
            DuplicateCandidate {
                modid: None,
                enabled: true,
                addon_type: AddonType::Mods,
                filename: "no-modid.jar".to_string(),
            },
        ];

        let mut files = HashMap::new();
        files.insert(
            "/mods/jei-1.jar".to_string(),
            FileHashes {
                sha512: [1; 64],
                md5: [1; 16],
            },
        );
        let packinfo = PackInfo { files };

        let groups = group_duplicates(&candidates, Some(&packinfo), &instance_path);

        assert_eq!(
            groups.len(),
            1,
            "only jei has more than one ENABLED file sharing a modid, got {groups:?}"
        );
        let group = &groups[0];
        assert_eq!(group.modid, "jei");
        assert_eq!(
            group.files.len(),
            2,
            "the disabled jei-3 file must not count toward the group"
        );
        assert_eq!(group.files[0].path, "/mods/jei-1.jar");
        assert!(group.files[0].pack_owned);
        assert_eq!(group.files[1].path, "/mods/jei-2.jar");
        assert!(!group.files[1].pack_owned);
    }

    #[test]
    fn group_duplicates_with_no_packinfo_marks_nothing_pack_owned() {
        let instance_path = InstancePath::new(PathBuf::from("/fake-instance"));
        let candidates = vec![
            DuplicateCandidate {
                modid: Some("jei".to_string()),
                enabled: true,
                addon_type: AddonType::Mods,
                filename: "jei-1.jar".to_string(),
            },
            DuplicateCandidate {
                modid: Some("jei".to_string()),
                enabled: true,
                addon_type: AddonType::Mods,
                filename: "jei-2.jar".to_string(),
            },
        ];

        let groups = group_duplicates(&candidates, None, &instance_path);

        assert_eq!(groups.len(), 1);
        assert!(groups[0].files.iter().all(|f| !f.pack_owned));
    }

    // repair_preview against a real temp-dir App: checks the pieces work
    // together and that the preview finds damage without changing the file.
    //
    // A new instance's first install is still pending in both fixtures. It
    // changed no installed files, so the preview is shown (see
    // `PendingSetupStatus::preview_withheld`).

    #[tokio::test]
    async fn repair_preview_detects_corruption_without_touching_the_file() {
        use crate::domain::instance::info;
        use crate::managers::instance::InstanceVersionSource;
        use md5::{Digest, Md5};

        let app = crate::setup_managers_for_test().await;

        let default_group_id = app.instance_manager().get_default_group().await.unwrap();
        let instance_id = app
            .instance_manager()
            .create_instance(
                default_group_id,
                String::from("test"),
                false,
                InstanceVersionSource::Version(info::GameVersion::Standard(
                    info::StandardVersion {
                        release: String::from("1.7.10"),
                        modloaders: Default::default(),
                    },
                )),
                String::new(),
            )
            .await
            .unwrap();

        let instance_path = app
            .settings_manager()
            .runtime_path
            .get_instances()
            .get_instance_path("test");

        let correct_md5: [u8; 16] = Md5::digest(b"correct-pack-bytes").into();
        let mut files = HashMap::new();
        files.insert(
            "/mods/a.jar".to_string(),
            FileHashes {
                sha512: [0; 64],
                md5: correct_md5,
            },
        );
        let recorded = PackInfo { files };

        tokio::fs::write(
            instance_path.get_root().join("packinfo.json"),
            packinfo::make_packinfo(recorded).unwrap(),
        )
        .await
        .unwrap();

        let mods_dir = instance_path.get_data_path().join("mods");
        tokio::fs::create_dir_all(&mods_dir).await.unwrap();
        let jar_path = mods_dir.join("a.jar");
        tokio::fs::write(&jar_path, b"corrupted-on-disk-bytes")
            .await
            .unwrap();

        let status = app
            .instance_manager()
            .pending_setup(instance_id)
            .await
            .unwrap();
        assert!(status.pending && !status.preview_withheld);

        let preview = app
            .instance_manager()
            .repair_preview(instance_id)
            .await
            .unwrap();

        assert!(preview.has_packinfo);
        assert_eq!(preview.without_re_enable.counts.restore_modified, 1);
        let entry = preview
            .without_re_enable
            .entries
            .iter()
            .find(|e| e.path == "/mods/a.jar")
            .expect("packinfo-tracked path must have a plan entry");
        assert_eq!(entry.action, PlanAction::Replace);

        // `re_enable_disabled` only affects the Disabled arm, so both variants
        // agree here.
        assert_eq!(
            preview.with_re_enable.counts, preview.without_re_enable.counts,
            "a modified-but-present file's outcome must not depend on re_enable_disabled"
        );

        // The preview left the damaged file as it was.
        let bytes_after = tokio::fs::read(&jar_path).await.unwrap();
        assert_eq!(bytes_after, b"corrupted-on-disk-bytes");
    }

    /// A damaged record previews as no record does, so Repair can be
    /// confirmed: it is the way out of one.
    #[tokio::test]
    async fn repair_preview_with_no_or_a_damaged_packinfo_reports_has_packinfo_false() {
        use crate::domain::instance::info;
        use crate::managers::instance::InstanceVersionSource;

        let app = crate::setup_managers_for_test().await;

        let default_group_id = app.instance_manager().get_default_group().await.unwrap();
        let instance_id = app
            .instance_manager()
            .create_instance(
                default_group_id,
                String::from("test-no-packinfo"),
                false,
                InstanceVersionSource::Version(info::GameVersion::Standard(
                    info::StandardVersion {
                        release: String::from("1.7.10"),
                        modloaders: Default::default(),
                    },
                )),
                String::new(),
            )
            .await
            .unwrap();

        let status = app
            .instance_manager()
            .pending_setup(instance_id)
            .await
            .unwrap();
        assert!(status.pending && !status.preview_withheld);

        let root = app
            .settings_manager()
            .runtime_path
            .get_instances()
            .get_instance_path("test-no-packinfo")
            .get_root();
        for damaged in [None, Some(&b"{\"_version\":"[..])] {
            if let Some(damaged) = damaged {
                std::fs::write(root.join("packinfo.json"), damaged).unwrap();
            }
            let preview = app
                .instance_manager()
                .repair_preview(instance_id)
                .await
                .unwrap();

            assert!(!preview.has_packinfo);
            assert!(preview.with_re_enable.entries.is_empty());
            assert_eq!(preview.with_re_enable.counts, RepairCounts::default());
            assert!(preview.without_re_enable.entries.is_empty());
            assert_eq!(preview.without_re_enable.counts, RepairCounts::default());
            assert!(preview.untracked.is_empty());
            assert!(preview.duplicates.is_empty());
        }
    }
    #[tokio::test]
    async fn preview_rejects_origin_for_edited_content() {
        use super::{OriginVerdict, origin_check::OriginResults};
        let tmp = tempfile::tempdir().unwrap();
        std::fs::create_dir(tmp.path().join("config")).unwrap();
        let path = tmp.path().join("config/retired.cfg");
        std::fs::write(&path, b"historical").unwrap();
        let record = PackInfo {
            files: [(
                "/config/current.cfg".into(),
                FileHashes {
                    md5: [0; 16],
                    sha512: [0; 64],
                },
            )]
            .into_iter()
            .collect(),
        };
        let context = super::PackProofContext {
            platform: "modrinth".into(),
            project_id: "pack".into(),
            version_id: "current".into(),
        };
        let results = OriginResults {
            context: Some(context.clone()),
            checked_hashes: [(
                "/config/retired.cfg".into(),
                super::origin_check::hash_file_sha512(&path).await.unwrap(),
            )]
            .into_iter()
            .collect(),
            verdicts: [(
                "/config/retired.cfg".into(),
                OriginVerdict::ShippedIn {
                    version_id: "older".into(),
                    version_name: "Older".into(),
                },
            )]
            .into_iter()
            .collect(),
        };
        let before =
            untracked_files_for_preview(tmp.path(), &record, Some(&results), Some(&context), false)
                .await
                .unwrap();
        assert!(matches!(
            before[0].origin,
            Some(OriginVerdict::ShippedIn { .. })
        ));
        std::fs::write(&path, b"user edits").unwrap();
        let after =
            untracked_files_for_preview(tmp.path(), &record, Some(&results), Some(&context), false)
                .await
                .unwrap();
        assert_eq!(after[0].origin, None);
    }
    #[test]
    fn setup_failures_keep_their_code_and_leave_diagnostics_out_of_the_ui() {
        use super::SetupFailure::*;
        use crate::error::{FeError, FeErrorCode, flattened};
        for failure in [
            OtherInstance,
            Changed,
            RepairChanged,
            PackFiles,
            Recovery,
            Cancel,
        ] {
            let code = failure.error_code();
            let message = failure.to_string();
            let error = anyhow::Error::new(failure.report("internal test diagnostic"));
            for response in [&error, &flattened(&error)] {
                let payload = serde_json::to_value(FeError::from_anyhow(response)).unwrap();
                assert_eq!(payload["cause"][0]["code"], code);
                assert_eq!(payload["cause"][0]["display"], message);
                assert!(!payload.to_string().contains("internal test diagnostic"));
            }
        }
    }

    #[test]
    fn selection_admission_and_persisted_marker_bind_content_context() {
        use super::{
            CleanupSelection, OriginVerdict, PackProofContext, origin_check::OriginResults,
            validate_cleanup_selections,
        };
        let context = PackProofContext {
            platform: "modrinth".into(),
            project_id: "pack".into(),
            version_id: "installed".into(),
        };
        let mut selection = CleanupSelection {
            path: "/config/retired.cfg".into(),
            sha512: hex::encode([1u8; 64]),
            context: context.clone(),
            proven: true,
        };
        let cache = OriginResults {
            context: Some(context.clone()),
            checked_hashes: [(selection.path.clone(), [1u8; 64])].into_iter().collect(),
            verdicts: [(
                selection.path.clone(),
                OriginVerdict::ShippedIn {
                    version_name: "Old".into(),
                    version_id: "old".into(),
                },
            )]
            .into_iter()
            .collect(),
        };
        assert!(validate_cleanup_selections(&[selection.clone()], &context, Some(&cache)).is_ok());
        let error = validate_cleanup_selections(&[selection.clone()], &context, None).unwrap_err();
        assert_eq!(
            error.downcast_ref::<super::SetupFailure>(),
            Some(&super::SetupFailure::RepairChanged)
        );
        selection.sha512 = hex::encode([2u8; 64]);
        assert!(validate_cleanup_selections(&[selection.clone()], &context, Some(&cache)).is_err());
        selection.proven = false;
        assert!(validate_cleanup_selections(&[selection.clone()], &context, None).is_ok());
        let marker = RepairMarkerFile {
            cleanup_selections: vec![selection.clone()],
            cleanup_batch: Some("cleanup-owned-storage".into()),
            ..Default::default()
        };
        assert_eq!(
            serde_json::from_str::<RepairMarkerFile>(&serde_json::to_string(&marker).unwrap())
                .unwrap(),
            marker
        );
        selection.context.version_id = "different".into();
        assert!(validate_cleanup_selections(&[selection.clone()], &context, None).is_err());
        selection.context = context.clone();
        selection.sha512 = "malformed".into();
        assert!(validate_cleanup_selections(&[selection], &context, None).is_err());
    }
}
