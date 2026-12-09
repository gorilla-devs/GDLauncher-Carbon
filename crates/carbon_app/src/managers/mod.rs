use std::cell::UnsafeCell;
use std::mem::MaybeUninit;
use std::ops::Deref;
use std::path::PathBuf;
use std::sync::{Arc, Weak};

use thiserror::Error;
use tokio::sync::broadcast::{self, error::RecvError};
use tracing::error;

pub use app::AppInner;
pub mod runtime_lifecycle;

use crate::api::InvalidationEvent;
use crate::api::keys::Key;
use crate::managers::settings::SettingsManager;

use self::account::AccountManager;
use self::download::DownloadManager;
use self::instance::InstanceManager;
use self::minecraft::MinecraftManager;
use self::rich_presence::RichPresenceManager;
use self::server::ServerManager;
use self::themes::ThemeManager;
use self::vtask::VisualTaskManager;

pub mod account;
pub(crate) mod db_bootstrap;
pub mod download;
pub mod instance;
pub mod java;
pub(crate) mod metadata;
mod metrics;
mod minecraft;
pub mod modplatforms;
mod orphan_pid;
#[cfg(test)]
mod restored_copy_tests;
pub mod rich_presence;
pub mod server;
mod settings;
pub mod system_info;
pub mod themes;
pub mod vtask;

pub type App = Arc<AppInner>;

#[derive(Error, Debug)]
pub enum AppError {
    #[error("manager {0} not found")]
    ManagerNotFound(String),
}

mod app {
    use metrics::MetricsManager;
    use sentry::capture_error;
    use tracing::{debug, error, info};

    use crate::{
        api::{CoreModuleStatus, update_core_module_status},
        cache_middleware, domain,
        iridium_client::get_client,
        managers::{db_bootstrap::DatabaseError, settings::terms_and_privacy::TermsAndPrivacy},
    };

    use self::java::{
        discovery::{Discovery, RealDiscovery},
        java_checker::RealJavaChecker,
    };

    use super::{
        java::JavaManager, metadata::cache::MetaCacheManager, modplatforms::ModplatformsManager,
        system_info::SystemInfoManager, *,
    };

    pub struct AppInner {
        pub(crate) runtime_lifecycle: Arc<super::runtime_lifecycle::RuntimeLifecycle>,
        settings_manager: SettingsManager,
        java_manager: JavaManager,
        pub(crate) minecraft_manager: MinecraftManager,
        account_manager: AccountManager,
        pub(crate) invalidation_channel: broadcast::Sender<InvalidationEvent>,
        download_manager: DownloadManager,
        pub(crate) instance_manager: InstanceManager,
        pub(crate) server_manager: ServerManager,
        meta_cache_manager: MetaCacheManager,
        pub(crate) metrics_manager: MetricsManager,
        pub(crate) modplatforms_manager: ModplatformsManager,
        pub(crate) reqwest_client: reqwest_middleware::ClientWithMiddleware,
        pub(crate) db: Arc<carbon_repos::db_exec::Db>,
        task_manager: VisualTaskManager,
        system_info_manager: SystemInfoManager,
        rich_presence_manager: rich_presence::RichPresenceManager,
        theme_manager: ThemeManager,
    }

    macro_rules! manager_getter {
        ($manager:ident: $type:path) => {
            pub(crate) fn $manager<'a>(self: &'a Arc<Self>) -> ManagerRef<'a, $type> {
                ManagerRef {
                    manager: &self.$manager,
                    app: &self,
                }
            }
        };
    }

    impl AppInner {
        pub async fn new(
            invalidation_channel: broadcast::Sender<InvalidationEvent>,
            runtime_path: PathBuf,
            gdl_base_api: String,
        ) -> App {
            // Asked before the database opens, because a changed checksum
            // resets the stored acceptance there. No answer is not fatal: the
            // database then opens without a known checksum.
            let latest_tos_privacy_checksum = TermsAndPrivacy::latest_consent_sha_within(
                &gdl_base_api,
                crate::managers::settings::terms_and_privacy::STARTUP_CONSENT_CHECK_BUDGET,
            )
            .await;

            let loaded_db = match db_bootstrap::load_and_migrate(
                runtime_path.clone(),
                latest_tos_privacy_checksum.clone(),
            )
            .await
            {
                Ok(loaded_db) => loaded_db,
                Err(e) => {
                    // Fatal DB outcomes already emitted their `_STATUS_:` line
                    // through the funnel; Electron shows the recovery
                    // ladder from that line. Exit cleanly so the status line is
                    // the single signal rather than burying it under a panic
                    // backtrace.
                    if e.downcast_ref::<DatabaseError>()
                        .map(|e| e.is_emitted_db_status())
                        .unwrap_or(false)
                    {
                        error!("Fatal database error; status already emitted, exiting gracefully");
                        // Exits through `logger::flush_and_exit` rather than a
                        // bare `std::process::exit`: the latter skips the file
                        // log's `WorkerGuard` drop entirely, which can lose
                        // this line (and the one just emitted in
                        // `load_and_migrate`) under CPU contention — the exact
                        // diagnostic a failed launch needs most.
                        crate::logger::flush_and_exit(2);
                    }
                    error!("Database migration failed: {}", e);
                    panic!("Database migration failed: {}", e);
                }
            };
            let db = loaded_db.db;

            update_core_module_status(CoreModuleStatus::LoadAndMigrate);

            // CurseForge rejects unauthenticated CDN downloads, so the key has to reach the
            // downloader as well as the API client.
            carbon_net::set_curseforge_api_key(env!(
                "CURSEFORGE_API_KEY",
                "missing curseforge env api key"
            ))
            .expect("Failed to parse CURSEFORGE_API_KEY as header value");

            let app = unsafe {
                let app = Arc::new(UnsafeCell::new(MaybeUninit::<AppInner>::uninit()));
                let unsaferef = UnsafeAppRef(Arc::downgrade(&app));

                let http_client = cache_middleware::new_client(
                    unsaferef.clone(),
                    get_client(gdl_base_api.clone()),
                );
                let inner = Arc::into_raw(app);

                (*inner).get().write(MaybeUninit::new(AppInner {
                    runtime_lifecycle: Arc::new(
                        super::runtime_lifecycle::RuntimeLifecycle::with_runtime_path(
                            &runtime_path,
                        ),
                    ),
                    settings_manager: SettingsManager::new(
                        runtime_path,
                        http_client.clone(),
                        gdl_base_api.clone(),
                        latest_tos_privacy_checksum,
                    ),
                    java_manager: JavaManager::new(),
                    minecraft_manager: MinecraftManager::new(),
                    account_manager: AccountManager::new(http_client.clone(), gdl_base_api.clone()),
                    modplatforms_manager: ModplatformsManager::new(unsaferef, gdl_base_api.clone()),
                    download_manager: DownloadManager::new(),
                    instance_manager: InstanceManager::new(),
                    server_manager: ServerManager::new(),
                    meta_cache_manager: MetaCacheManager::new(),
                    metrics_manager: MetricsManager::new(http_client.clone(), gdl_base_api.clone()),
                    invalidation_channel,
                    reqwest_client: http_client.clone(),
                    db,
                    task_manager: VisualTaskManager::new(),
                    system_info_manager: SystemInfoManager::new(),
                    rich_presence_manager: rich_presence::RichPresenceManager::new(),
                    theme_manager: ThemeManager::new(),
                }));

                // SAFETY: This pointer cast is safe because UnsafeCell and MaybeUninit do not
                // change the repr of their contained type.
                Arc::from_raw(inner.cast::<AppInner>())
            };

            let timer = tokio::time::Instant::now();
            info!("Starting account refresh service");
            account::AccountRefreshService::start(Arc::downgrade(&app)).await;
            info!("Account refresh service started in {:?}", timer.elapsed());

            let _app = app.clone();
            tokio::spawn(async move {
                let settings = _app.settings_manager().get_settings().await;

                match settings {
                    Ok(settings) => {
                        let show_app_close_warning = settings.show_app_close_warning;
                        info!("_SHOW_APP_CLOSE_WARNING_:{}", show_app_close_warning);
                        crate::launcher::tell(format_args!(
                            "_SHOW_APP_CLOSE_WARNING_:{}",
                            show_app_close_warning
                        ));
                        info!("_POTATO_PC_MODE_:{}", settings.reduced_motion);
                        crate::launcher::tell(format_args!(
                            "_POTATO_PC_MODE_:{}",
                            settings.reduced_motion
                        ));
                    }
                    Err(e) => {
                        error!("Error getting settings: {e}");
                    }
                };
            });

            // Send GDL account email for Overwolf ad personalization
            let _app = app.clone();
            tokio::spawn(async move {
                if let Err(e) = _app.account_manager().publish_initial_gdl_identity().await {
                    error!("Error publishing initial GDL identity: {e}");
                }
            });

            let _app = app.clone();
            tokio::spawn(async move {
                let _ = _app.clone().rich_presence_manager().start_presence().await;
            });

            let _app = app.clone();
            tokio::spawn(async move {
                let _ = _app
                    .reqwest_client
                    .get(format!("{}/v1/announcement", gdl_base_api))
                    .send()
                    .await;

                let _ = _app
                    .metrics_manager()
                    .track_event(domain::metrics::GDLMetricsEvent::LauncherStarted)
                    .await;
            });

            app
        }

        /// Brings up instance scanning, server scanning and metadata caching.
        ///
        /// Deliberately not called from [`AppInner::new`]: `scan_instances`
        /// reconciles every on-disk pidfile and removes the ones whose pid is
        /// not a live JVM, so a constructor that started it would be mutating
        /// on-disk state behind the caller's back with no way to wait for it.
        /// The caller decides — the app spawns this so a full scan does not
        /// hold up startup, tests await it so it is finished before they run.
        pub(crate) async fn start_background_tasks(self: &Arc<Self>) {
            let bg_total = std::time::Instant::now();
            let ownership = async {
                self.runtime_lifecycle.reconcile_children().await?;
                let runtime = &self.settings_manager().runtime_path;
                self.runtime_lifecycle
                    .reconcile_root(&runtime.get_instances().to_path(), instance::PID_FILE_NAME)
                    .await?;
                self.runtime_lifecycle
                    .reconcile_root(
                        &runtime.get_servers().to_path(),
                        server::provider::PID_FILE_NAME,
                    )
                    .await?;
                Ok(())
            }
            .await;
            if let Err(error) = ownership {
                self.runtime_lifecycle.reconciliation_finished(Err(error));
            }

            // Before the instance scan, which can take a while: a user who
            // quits this first session early and goes back to 2.0.40 still
            // leaves every server a server.json to come back from after a
            // reset there. A move of the data folder cannot begin until the
            // startup check below has finished.
            let t = std::time::Instant::now();
            self.clone()
                .server_manager()
                .backfill_server_records()
                .await;
            debug!(
                "[startup-timing] server_manager.backfill_server_records completed in {:.2}s",
                t.elapsed().as_secs_f64()
            );

            let t = std::time::Instant::now();
            self.clone()
                .instance_manager()
                .launch_background_tasks()
                .await;
            debug!(
                "[startup-timing] instance_manager.launch_background_tasks (scan_instances) completed in {:.2}s",
                t.elapsed().as_secs_f64()
            );

            let t = std::time::Instant::now();
            self.clone()
                .server_manager()
                .launch_background_tasks()
                .await;
            debug!(
                "[startup-timing] server_manager.launch_background_tasks completed in {:.2}s",
                t.elapsed().as_secs_f64()
            );

            self.runtime_lifecycle.reconciliation_finished(Ok(()));
            let t = std::time::Instant::now();
            self.meta_cache_manager().launch_background_tasks().await;
            debug!(
                "[startup-timing] meta_cache_manager.launch_background_tasks completed in {:.2}s",
                t.elapsed().as_secs_f64()
            );

            self.theme_manager().launch_watcher();

            debug!(
                "[startup-timing] all background tasks ready, emitting LaunchBackgroundTasks status (took {:.2}s)",
                bg_total.elapsed().as_secs_f64()
            );
            update_core_module_status(CoreModuleStatus::LaunchBackgroundTasks);
        }

        manager_getter!(metrics_manager: MetricsManager);
        manager_getter!(modplatforms_manager: ModplatformsManager);
        manager_getter!(settings_manager: SettingsManager);
        manager_getter!(java_manager: JavaManager);
        manager_getter!(minecraft_manager: MinecraftManager);
        manager_getter!(account_manager: AccountManager);
        manager_getter!(download_manager: DownloadManager);
        manager_getter!(task_manager: VisualTaskManager);
        manager_getter!(instance_manager: InstanceManager);
        manager_getter!(server_manager: ServerManager);
        manager_getter!(meta_cache_manager: MetaCacheManager);
        manager_getter!(system_info_manager: SystemInfoManager);
        manager_getter!(rich_presence_manager: RichPresenceManager);
        manager_getter!(theme_manager: ThemeManager);

        pub fn invalidate(&self, key: Key, args: Option<serde_json::Value>) {
            self.send_invalidation(key, args);

            // The Java overview is built from these, so it goes stale with them.
            if crate::managers::java::overview::OVERVIEW_SOURCES
                .iter()
                .any(|source| source.full == key.full)
            {
                self.send_invalidation(crate::api::keys::java::GET_JAVA_OVERVIEW, None);
                // So do the instances on the wrong Java, from the same
                // instances and Javas.
                self.send_invalidation(crate::api::keys::instance::GET_JAVA_MISMATCHES, None);

                // So do the advisory matches, which say whether an instance
                // uses each Java.
                let matches = crate::api::keys::java::GET_JAVA_ADVISORY_MATCHES;
                if key.full != matches.full {
                    self.send_invalidation(matches, None);
                }
            }

            // The Minecraft ranges fold by what is installed and
            // downloadable.
            if crate::managers::java::overview::RANGE_SOURCES
                .iter()
                .any(|source| source.full == key.full)
            {
                self.send_invalidation(crate::api::keys::java::GET_MINECRAFT_JAVA_MAJORS, None);
            }

            // Instance details resolve the instance's Java from these.
            if crate::managers::java::instance_java::RESOLUTION_SOURCES
                .iter()
                .any(|source| source.full == key.full)
            {
                self.send_invalidation(crate::api::keys::instance::INSTANCE_DETAILS, None);
            }
        }

        fn send_invalidation(&self, key: Key, args: Option<serde_json::Value>) {
            match self
                .invalidation_channel
                .send(InvalidationEvent::new(key.full, args))
            {
                Ok(_) => {}
                Err(e) => {
                    error!("Error sending invalidation request: {e}");
                }
            }
        }

        pub async fn wait_for_invalidation(
            &self,
            key: Key,
        ) -> Result<InvalidationEvent, RecvError> {
            let mut recv = self.invalidation_channel.subscribe();
            loop {
                let event = recv.recv().await?;
                if event.key == key.full {
                    return Ok(event);
                }
            }
        }
    }
}

pub struct ManagerRef<'a, T> {
    pub manager: &'a T,
    pub app: &'a Arc<AppInner>,
}

impl<T> Copy for ManagerRef<'_, T> {}

impl<T> Clone for ManagerRef<'_, T> {
    fn clone(&self) -> Self {
        *self
    }
}

impl<T> Deref for ManagerRef<'_, T> {
    type Target = T;

    fn deref(&self) -> &Self::Target {
        self.manager
    }
}

pub struct AppRef(pub Weak<AppInner>);

impl AppRef {
    pub fn upgrade(&self) -> App {
        self.0
            .upgrade()
            .expect("App was dropped before its final usage")
    }
}

// Unsafe, possibly uninitialized weak ref to AppInner
//
// SAFETY:
// This type (both MaybeUninits) must be initialized before it is used or dropped.
#[derive(Clone)]
pub struct UnsafeAppRef(Weak<UnsafeCell<MaybeUninit<AppInner>>>);

unsafe impl Send for UnsafeAppRef {}

unsafe impl Sync for UnsafeAppRef {}

impl UnsafeAppRef {
    // SAFETY:
    // This type must me initialized before it is used.
    pub unsafe fn upgrade(&self) -> App {
        let arc = self
            .0
            .upgrade()
            .expect("App was dropped before its final usage");

        let inner = Arc::into_raw(arc);
        // SAFETY: This pointer cast is safe because UnsafeCell and MaybeUninit do not
        // change the repr of their contained type.
        Arc::from_raw(inner.cast::<AppInner>())
    }
}

// mod test {
//     use crate::app::App;
//     use env_logger::Builder;
//     use log::{trace, LevelFilter};
//     use std::time::Duration;

//     #[tokio::test]
//     #[tracing_test::traced_test]
//     async fn read_write_theme_ok() {
//         Builder::new().filter_level(LevelFilter::Trace).init();

//         let theme = "super good theme";
//         trace!("trying write theme {}", theme);

//         let (invalidation_channel, _) = tokio::sync::broadcast::channel(1);

//         let app = App::new_with_invalidation_channel(invalidation_channel).await;
//         let app = app.read().await;

//         let configuration_manager = app.configuration_manager.as_ref().expect("");
//         let configuration_manager = configuration_manager.read().await;

//         configuration_manager
//             .set_theme(theme.to_string())
//             .await
//             .expect("unable to write theme");

//         let read_theme = configuration_manager
//             .get_theme()
//             .await
//             .expect("unable to read theme");

//         assert_eq!(read_theme, theme);

//         trace!("read correctly theme from configuration");
//     }
// }
