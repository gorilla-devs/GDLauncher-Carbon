//! A database put back from a small copy taken earlier, started against the
//! data folder as it is today: the launcher must list what is on disk now, not
//! what the copy remembers.
//!
//! The copy is made by `write_slim_copy` from a database the app filled, then
//! the disk changes the way it would after the copy: an instance and a server
//! are added, an instance and a server are deleted, and the installed Javas
//! the copy names are removed. The copy is then put in place of
//! `gdl_conf.db` as a restore leaves it, beside the same folders, and the app
//! starts on it as the launcher does.

use super::App;
use super::instance::{InstanceVersionSource, ListInstance, ListInstanceStatus};
use super::java::discovery::{Discovery, RealDiscovery};
use super::java::java_checker::RealJavaChecker;
use super::java::test_support::add_managed;
use super::metadata::cache::CacheEntityId;
use crate::domain::instance::AddonType;
use crate::domain::instance::InstanceId;
use crate::domain::instance::info::{GameVersion, StandardVersion};
use crate::domain::java::SystemJavaProfileName;
use crate::domain::server::ServerListEntry;
use carbon_repos::dbtypes::DbDateTime;
use carbon_repos::repos::java as java_repo;
use carbon_repos::repos::server as server_repo;
use carbon_repos::repos::{instance as instance_repo, mod_file_cache as mfcdb};
use std::path::{Path, PathBuf};
use std::time::Duration;
use strum::IntoEnumIterator;

const KEPT: &str = "Kept Instance";
const MODDED: &str = "Modded Instance";
const DELETED: &str = "Deleted After Backup";
const MADE: &str = "Made After Backup";
const KEPT_SERVER: &str = "kept-server";
const DELETED_SERVER: &str = "deleted-server";
const MADE_SERVER: &str = "made-server";
const LINKED_JAVA: &str = "linked-java";
const UNLINKED_JAVA: &str = "unlinked-java";
const MOD_FILE: &str = "example.jar";
const MOD_ID: &str = "restoredexample";

/// Generous: the machine running the tests may be busy.
const SETTLE: Duration = Duration::from_secs(90);

struct Restored {
    /// The app the copy was taken from. Kept alive so its background work
    /// never runs against a dropped runtime while the restored app is read.
    _before: crate::TestEnv,
    after: crate::TestEnv,
    deleted_instance: InstanceId,
    modded_instance: InstanceId,
    /// What the start's Java step returned.
    java_start: anyhow::Result<()>,
}

async fn create_instance(app: &App, name: &str) -> (InstanceId, PathBuf) {
    let group = app.instance_manager().get_default_group().await.unwrap();
    let id = app
        .instance_manager()
        .create_instance(
            group,
            name.into(),
            false,
            InstanceVersionSource::Version(GameVersion::Standard(StandardVersion {
                release: "1.20.1".into(),
                modloaders: Default::default(),
            })),
            String::new(),
        )
        .await
        .unwrap();
    let row = instance_repo::get_instance(&app.db, id.0)
        .await
        .unwrap()
        .unwrap();
    let root = app
        .settings_manager()
        .runtime_path
        .get_instances()
        .to_path()
        .join(&row.shortpath);
    (id, root)
}

/// A jar whose only content is a Fabric mod description, so its metadata is
/// read from the file itself.
fn fabric_jar() -> Vec<u8> {
    use std::io::Write;
    let mut zip = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
    zip.start_file(
        "fabric.mod.json",
        zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored),
    )
    .unwrap();
    let body = format!(
        r#"{{"schemaVersion":1,"id":"{MOD_ID}","version":"1.0.0","name":"Restored Example"}}"#
    );
    zip.write_all(body.as_bytes()).unwrap();
    zip.finish().unwrap().into_inner()
}

/// A server row and its folder, as the server tests make them, with the
/// `server.json` record a start writes beside it.
async fn insert_server(app: &App, shortpath: &str) -> (i32, PathBuf) {
    let group = app.server_manager().get_default_group().await.unwrap();
    let id = server_repo::insert_server(
        &app.db,
        format!("{shortpath} name"),
        shortpath.to_owned(),
        0,
        group.0,
        "1.20.1".into(),
        25565,
        "vanilla".into(),
        None,
        None,
        None,
        None,
        None,
        Some(0),
        DbDateTime(chrono::Utc::now().into()),
    )
    .await
    .unwrap();
    let root = app
        .settings_manager()
        .runtime_path
        .get_servers()
        .get_server_path(shortpath)
        .get_root();
    tokio::fs::create_dir_all(root.join("server"))
        .await
        .unwrap();
    app.clone().server_manager().backfill_server_records().await;
    assert!(
        root.join(super::server::record::RECORD_FILE_NAME).is_file(),
        "the server record was not written"
    );
    (id as i32, root)
}

fn copy_dir(from: &Path, to: &Path) {
    std::fs::create_dir_all(to).unwrap();
    for entry in std::fs::read_dir(from).unwrap() {
        let entry = entry.unwrap();
        let target = to.join(entry.file_name());
        if entry.file_type().unwrap().is_dir() {
            copy_dir(&entry.path(), &target);
        } else {
            std::fs::copy(entry.path(), target).unwrap();
        }
    }
}

fn count(db: &rusqlite::Connection, table: &str) -> i64 {
    db.query_row(&format!("SELECT COUNT(*) FROM \"{table}\""), [], |row| {
        row.get(0)
    })
    .unwrap()
}

async fn wait_for<F, Fut>(what: &str, mut done: F)
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = bool>,
{
    tokio::time::timeout(SETTLE, async {
        while !done().await {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("{what} did not happen within {SETTLE:?}"));
}

/// Finds no Java installed on this machine, so the start's Java step only
/// checks the rows the database has and the Javas GDLauncher installed in the
/// data folder.
struct NoSystemJavas(RealDiscovery);

#[async_trait::async_trait]
impl Discovery for NoSystemJavas {
    fn new(runtime_path: carbon_rt_path::RuntimePath) -> Self {
        Self(RealDiscovery::new(runtime_path))
    }

    async fn find_java_paths(&self) -> Vec<PathBuf> {
        vec![]
    }

    async fn find_managed_java_paths(&self) -> Vec<PathBuf> {
        self.0.find_managed_java_paths().await
    }
}

/// What the launcher's start does on `runtime`: open the database, run the
/// startup scans, then check the Javas, in that order. Returns the app and
/// what the Java check returned; the launcher stops on an error there.
async fn start_launcher(runtime: PathBuf) -> (crate::TestEnv, anyhow::Result<()>) {
    let (invalidation_sender, invalidation_recv) = tokio::sync::broadcast::channel(200);
    let app = super::AppInner::new(
        invalidation_sender,
        runtime.clone(),
        crate::util::base_api::get_base_api_env!(),
    )
    .await;
    crate::start_background_tasks_or_panic(&app).await;

    let settings = app.settings_manager().get_settings().await.unwrap();
    super::java::major_defaults::migrate_major_defaults(&app.db, &settings)
        .await
        .unwrap();
    let link_profiles = super::java::major_defaults::major_defaults_migrated(&app.db)
        .await
        .unwrap();
    let java_start = super::java::JavaManager::scan_and_sync(
        &app.db,
        &NoSystemJavas::new(app.settings_manager().runtime_path.clone()),
        &RealJavaChecker::new(app.runtime_lifecycle.clone()),
        link_profiles,
    )
    .await;

    (
        crate::TestEnv {
            tmpdir: runtime,
            app,
            invalidation_recv,
        },
        java_start,
    )
}

async fn restored_scenario() -> Restored {
    let before = crate::setup_managers_for_test().await;
    let app = before.app.clone();
    app.settings_manager()
        .set(
            carbon_repos::repos::app_configuration::AppConfigurationPatch {
                deletion_through_recycle_bin: Some(false),
                ..Default::default()
            },
        )
        .await
        .unwrap();

    // What the copy will remember.
    create_instance(&app, KEPT).await;
    let (deleted_instance, deleted_root) = create_instance(&app, DELETED).await;
    let (modded_instance, modded_root) = create_instance(&app, MODDED).await;
    let mods = AddonType::Mods.get_folder_path(
        &app.settings_manager()
            .runtime_path
            .get_instances()
            .get_instance_path(modded_root.file_name().unwrap().to_str().unwrap()),
    );
    tokio::fs::create_dir_all(&mods).await.unwrap();
    tokio::fs::write(mods.join(MOD_FILE), fabric_jar())
        .await
        .unwrap();
    app.meta_cache_manager()
        .override_caching_and_wait(CacheEntityId::Instance(modded_instance), false, false)
        .await
        .unwrap();
    assert_eq!(
        mfcdb::get_mod_files_by_instance(&app.db, modded_instance.0)
            .await
            .unwrap()
            .len(),
        1,
        "the mod was not cached before the copy"
    );

    insert_server(&app, KEPT_SERVER).await;
    let (_, deleted_server_root) = insert_server(&app, DELETED_SERVER).await;

    let linked = add_managed(&app, LINKED_JAVA, "zulu21-linked", "21.0.5", 1).await;
    add_managed(&app, UNLINKED_JAVA, "zulu17-unlinked", "17.0.13", 1).await;
    let profile = SystemJavaProfileName::iter()
        .find(|profile| {
            profile.is_java_version_compatible(&crate::domain::java::JavaVersion::from_major(21))
        })
        .unwrap();
    java_repo::set_profile_java(&app.db, &profile.to_string(), Some(&linked.id))
        .await
        .unwrap();

    // The copy, as an update takes it before changing the database.
    let copies = tempfile::tempdir().unwrap();
    let copy = copies.path().join("gdl_conf.backup-stable.db");
    {
        let live = rusqlite::Connection::open(before.tmpdir.join("gdl_conf.db")).unwrap();
        carbon_repos::slim_copy::write_slim_copy(&live, &copy, std::time::SystemTime::now())
            .unwrap();
    }
    {
        let copy = rusqlite::Connection::open(&copy).unwrap();
        // The same format as this build: no migration runs on the restore.
        let version: i32 = copy
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .unwrap();
        assert_eq!(version, carbon_repos::get_migrations().0.count());
        // The copy leaves the caches empty.
        assert_eq!(count(&copy, "ModFileCache"), 0);
        assert_eq!(count(&copy, "ModMetadata"), 0);
        assert_eq!(count(&copy, "Instance"), 3);
        assert_eq!(count(&copy, "Server"), 2);
        assert_eq!(count(&copy, "Java"), 2);
    }

    // What happened on disk after the copy.
    create_instance(&app, MADE).await;
    app.instance_manager()
        .delete_instance(deleted_instance)
        .await
        .unwrap();
    wait_for("the instance deletion", || {
        let root = deleted_root.clone();
        async move { !root.exists() }
    })
    .await;
    insert_server(&app, MADE_SERVER).await;
    tokio::fs::remove_dir_all(&deleted_server_root)
        .await
        .unwrap();
    tokio::fs::remove_dir_all(
        app.settings_manager()
            .runtime_path
            .get_managed_javas()
            .to_path(),
    )
    .await
    .unwrap();
    assert!(!Path::new(&linked.path).exists());

    // Today's data folder with the copy restored over its database: the copy
    // becomes gdl_conf.db with no -wal or -shm beside it, and the restore
    // leaves its marker.
    let runtime = dunce::canonicalize(tempfile::tempdir().unwrap().into_path()).unwrap();
    let from = &app.settings_manager().runtime_path;
    copy_dir(&from.get_instances().to_path(), &runtime.join("instances"));
    copy_dir(&from.get_servers().to_path(), &runtime.join("servers"));
    std::fs::copy(&copy, runtime.join("gdl_conf.db")).unwrap();
    std::fs::write(
        runtime.join(carbon_repos::backup::RESTORED_MARKER),
        br#"{"backup":"gdl_conf.backup-stable.db"}"#,
    )
    .unwrap();
    assert!(!runtime.join("gdl_conf.db-wal").exists());
    assert!(!runtime.join("gdl_conf.db-shm").exists());

    let (after, java_start) = start_launcher(runtime).await;

    Restored {
        _before: before,
        after,
        deleted_instance,
        modded_instance,
        java_start,
    }
}

async fn listed_instances(app: &App) -> Vec<ListInstance> {
    app.instance_manager()
        .list_groups()
        .await
        .unwrap()
        .into_iter()
        .flat_map(|group| group.instances)
        .collect()
}

async fn listed_servers(app: &App) -> Vec<ServerListEntry> {
    app.server_manager()
        .list_groups()
        .await
        .unwrap()
        .into_iter()
        .flat_map(|group| group.servers)
        .collect()
}

fn named<'a>(instances: &'a [ListInstance], name: &str) -> Option<&'a ListInstance> {
    instances.iter().find(|instance| instance.name == name)
}

#[tokio::test]
async fn an_instance_made_after_the_backup_is_listed_again_from_its_folder() {
    let restored = restored_scenario().await;
    let instances = listed_instances(&restored.after).await;

    let made = named(&instances, MADE).expect("the instance made after the copy is not listed");
    assert!(matches!(made.status, ListInstanceStatus::Valid(_)));
    // Back in the database too, so it stays after the next start.
    assert!(
        instance_repo::get_instance(&restored.after.db, made.id.0)
            .await
            .unwrap()
            .is_some()
    );
    for name in [KEPT, MODDED] {
        assert!(named(&instances, name).is_some(), "{name} is not listed");
    }
}

#[tokio::test]
async fn an_instance_deleted_after_the_backup_is_not_listed() {
    let restored = restored_scenario().await;
    let instances = listed_instances(&restored.after).await;

    assert!(named(&instances, DELETED).is_none());
    assert!(
        instances
            .iter()
            .all(|instance| instance.id != restored.deleted_instance)
    );
    // The rest of the library is there: the start went through.
    let mut names: Vec<_> = instances.iter().map(|i| i.name.as_str()).collect();
    names.sort();
    assert_eq!(names, vec![KEPT, MADE, MODDED]);
}

#[tokio::test]
async fn a_server_made_after_the_backup_comes_back_from_its_record() {
    let restored = restored_scenario().await;
    let servers = listed_servers(&restored.after).await;

    let made = servers
        .iter()
        .find(|server| server.name == format!("{MADE_SERVER} name"))
        .expect("the server made after the copy is not listed");
    let row = server_repo::get_server(&restored.after.db, made.id.0)
        .await
        .unwrap()
        .expect("the restored server has no row");
    assert_eq!(row.shortpath, MADE_SERVER);
    assert_eq!(row.game_version, "1.20.1");
    assert_eq!(
        restored
            .after
            .app
            .clone()
            .server_manager()
            .restored_server_count(),
        1
    );
    assert!(
        servers
            .iter()
            .any(|server| server.name == format!("{KEPT_SERVER} name"))
    );
}

#[tokio::test]
async fn a_java_row_whose_files_are_gone_does_not_stop_the_start() {
    let restored = restored_scenario().await;
    if let Err(error) = &restored.java_start {
        panic!("the start's Java step failed: {error:#}");
    }

    let javas: Vec<_> = restored
        .after
        .java_manager()
        .get_available_javas()
        .await
        .unwrap()
        .into_values()
        .flatten()
        .collect();
    // A Java nothing is set to use is removed with its files.
    assert!(javas.iter().all(|java| java.id != UNLINKED_JAVA));
    // One a Java setting uses stays, marked as not working, so the setting
    // still says which Java it was.
    let linked = javas
        .iter()
        .find(|java| java.id == LINKED_JAVA)
        .expect("the Java a setting uses was removed");
    assert!(!linked.is_valid);
}

#[tokio::test]
async fn the_empty_caches_are_filled_again_for_an_instance_with_mods() {
    let restored = restored_scenario().await;
    let app = restored.after.app.clone();
    let id = restored.modded_instance;

    // Filled by the start itself: the instance scan queues each instance's
    // local addon pass. Nothing here asks for the mods first.
    wait_for("the mod cache refill", || {
        let app = app.clone();
        async move {
            mfcdb::get_mod_files_by_instance(&app.db, id.0)
                .await
                .unwrap()
                .len()
                == 1
        }
    })
    .await;

    let mods = app.instance_manager().list_mods(id, None).await.unwrap();
    assert_eq!(mods.len(), 1, "{mods:?}");
    let listed = &mods[0];
    assert_eq!(listed.filename, MOD_FILE);
    assert!(listed.enabled);
    let metadata = listed
        .metadata
        .as_ref()
        .expect("the mod has no metadata after the refill");
    assert_eq!(metadata.modid.as_deref(), Some(MOD_ID));
    assert_eq!(metadata.name.as_deref(), Some("Restored Example"));
    assert!(!metadata.sha_512.is_empty());
}
