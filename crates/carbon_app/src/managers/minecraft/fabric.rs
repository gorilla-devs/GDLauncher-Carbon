use anyhow::Context;
use chrono::Utc;
use daedalus::modded::{LoaderVersion, Manifest, PartialVersionInfo};
use thiserror::Error;
use tokio::sync::Mutex;
use tracing::trace;
use url::Url;

use carbon_repos::db_exec::Db;
use carbon_repos::dbtypes::DbDateTime;
use carbon_repos::repos::version_meta;

use super::META_VERSION;

#[derive(Error, Debug)]
pub enum FabricManifestError {
    #[error("Could not fetch fabric manifest from launchermeta: {0}")]
    NetworkError(#[from] reqwest::Error),
}

pub async fn get_manifest(
    reqwest_client: &reqwest_middleware::ClientWithMiddleware,
    meta_base_url: &reqwest::Url,
) -> anyhow::Result<Manifest> {
    let server_url = meta_base_url.join(&format!("fabric/{}/manifest.json", META_VERSION))?;
    let new_manifest = reqwest_client
        .get(server_url)
        .send()
        .await?
        .json::<Manifest>()
        .await
        .map_err(FabricManifestError::from)?;

    Ok(new_manifest)
}

pub async fn get_version(
    db: &Db,
    reqwest_client: &reqwest_middleware::ClientWithMiddleware,
    fabric_version: &str,
    meta_base_url: &Url,
) -> anyhow::Result<PartialVersionInfo> {
    let db_entry_name = format!("fabric-{}", fabric_version);

    static LOCK: Mutex<()> = Mutex::const_new(());
    let _guard = LOCK.lock().await;

    let version_url = meta_base_url.join(&format!(
        "fabric/{}/versions/{}.json",
        META_VERSION, fabric_version
    ))?;

    let update_cache = || async {
        let resp = reqwest_client.get(version_url.clone()).send().await?;

        let status = resp.status();

        if !status.is_success() {
            anyhow::bail!(
                "Failed to fetch fabric version from `{}`: {}",
                version_url.clone(),
                status
            );
        }

        let version_bytes = resp.bytes().await.with_context(|| {
            format!(
                "Failed to fetch fabric version from `{}`: {}",
                version_url.clone(),
                status
            )
        })?;

        // Validate the freshly fetched body before caching it: a 200 response with an
        // unparseable body must not overwrite a previously-good cached version.
        let parsed =
            serde_json::from_slice::<PartialVersionInfo>(&version_bytes).with_context(|| {
                format!(
                    "Failed to parse fabric version from `{}`",
                    version_url.clone()
                )
            })?;

        version_meta::upsert_partial_version_info(
            db,
            &db_entry_name,
            &version_bytes,
            DbDateTime(Utc::now().fixed_offset()),
        )
        .await?;

        Ok(parsed)
    };

    match update_cache().await {
        Ok(parsed) => Ok(parsed),
        Err(err) => {
            let db_cache = version_meta::get_partial_version_info(db, &db_entry_name)
                .await
                .map_err(|err| anyhow::anyhow!("Failed to query db: {}", err))?;

            if let Some(db_cache) = db_cache {
                let db_cache = serde_json::from_slice(&db_cache.partial_version_info);

                if let Ok(db_cache) = db_cache {
                    trace!("Fabric version {} found in cache", fabric_version);
                    return Ok(db_cache);
                } else {
                    tracing::warn!(
                        "Failed to deserialize fabric version for {} from cache, re-fetching from {}",
                        fabric_version,
                        version_url.clone()
                    );
                }
            }

            anyhow::bail!(
                "Failed to fetch fabric version from `{}`: {}",
                version_url,
                err
            );
        }
    }
}

pub fn replace_template(
    template_info: &PartialVersionInfo,
    game_version: &str,
    template: &str,
) -> PartialVersionInfo {
    let mut version_info = template_info.clone();
    version_info.id = version_info.id.replace(template, game_version);
    version_info.inherits_from = version_info.inherits_from.replace(template, game_version);
    for library in version_info.libraries.iter_mut() {
        library.name.version = library.name.version.replace(template, game_version);
    }

    version_info
}

/// The game versions Legacy Fabric makes mappings for (meta.legacyfabric.net,
/// 2026-12-11): Fabric's own start at 18w43b, and none of these is one of
/// them, so a Fabric instance on one of these is a Legacy Fabric instance.
/// ATLauncher and Prism Launcher make such instances with the regular
/// fabric-loader and Legacy Fabric's mappings.
const LEGACY_FABRIC_GAME_VERSIONS: &[&str] = &[
    "1.13.2",
    "1.12.2",
    "1.11.2",
    "1.10.2",
    "1.9.4",
    "1.8.9",
    "1.8.8",
    "1.8.7",
    "1.8.6",
    "1.8.5",
    "1.8.4",
    "1.8.3",
    "1.8.2",
    "1.8.1",
    "1.8",
    "1.7.10",
    "1.7.9",
    "1.7.8",
    "1.7.7",
    "1.7.6",
    "1.7.5",
    "1.7.4",
    "1.7.3",
    "1.7.2",
    "1.7.1",
    "1.7",
    "1.6.4",
    "1.6.3",
    "1.6.2",
    "1.6.1",
    "1.6",
    "1.5.2",
    "1.5.1",
    "1.5",
    "1.4.7",
    "1.4.6",
    "1.4.5",
    "1.4.4",
    "1.4.3",
    "1.4.2",
    "1.4.1",
    "1.4",
    "1.3.2",
    "1.3.1",
    "1.3",
    "15w14a",
    "1.8.2-pre7",
    "1.8.2-pre6",
    "1.8.2-pre5",
    "1.8.2-pre4",
    "1.8.2-pre3",
    "1.8.2-pre2",
    "1.8.2-pre1",
    "1.8.1-pre5",
    "1.8.1-pre4",
    "1.8.1-pre3",
    "1.8.1-pre2",
    "1.8.1-pre1",
    "1.7.10-pre4",
    "1.7.10-pre3",
    "1.7.10-pre2",
    "1.7.10-pre1",
    "1.7.6-pre2",
    "1.7.6-pre1",
    "13w49a",
    "13w48b",
    "13w48a",
    "13w47e",
    "13w47d",
    "13w47c",
    "13w47b",
    "13w47a",
    "2point0_purple",
    "2point0_blue",
    "2point0_red",
    "13w11a",
];

const LEGACY_FABRIC_MAVEN: &str = "https://maven.legacyfabric.net/";

/// Whether a Fabric instance on `game_version` runs Legacy Fabric.
pub fn is_legacy_fabric_game(game_version: &str) -> bool {
    LEGACY_FABRIC_GAME_VERSIONS.contains(&game_version)
}

/// The Fabric loader profile for `game_version`, from the metadata server's
/// `template`. On a game version Fabric makes mappings for, the template with
/// the game version filled in, as always. On a Legacy Fabric one, what Legacy
/// Fabric's own profile holds: the same loader with Legacy Fabric's mappings,
/// and the game's own launch arguments, which a profile with arguments of its
/// own would take away from a game that has no `arguments` of its own.
pub fn loader_profile(
    template_info: &PartialVersionInfo,
    game_version: &str,
    template: &str,
    game_arguments: Option<&str>,
) -> PartialVersionInfo {
    let mut profile = replace_template(template_info, game_version, template);
    if !is_legacy_fabric_game(game_version) {
        return profile;
    }
    for library in profile.libraries.iter_mut() {
        if library.name.package == "net.fabricmc" && library.name.artifact == "intermediary" {
            library.name.package = "net.legacyfabric".to_string();
            library.url = Some(LEGACY_FABRIC_MAVEN.to_string());
            library.downloads = None;
            library.checksums = None;
        }
    }
    profile.arguments = None;
    profile.minecraft_arguments = game_arguments.map(str::to_owned);
    profile
}

#[cfg(test)]
mod legacy_fabric_tests {
    use super::*;
    use daedalus::minecraft::VersionInfo;

    const DUMMY: &str = "${gdlauncher.gameVersion}";

    /// Fabric 0.16.10 as the metadata server serves it, shortened.
    fn template() -> PartialVersionInfo {
        serde_json::from_value(serde_json::json!({
            "id": format!("fabric-loader-0.16.10-{DUMMY}"),
            "inheritsFrom": DUMMY,
            "releaseTime": "2025-01-08T16:20:43Z",
            "time": "2025-01-08T16:20:43Z",
            "mainClass": "net.fabricmc.loader.impl.launch.knot.KnotClient",
            "arguments": { "jvm": ["-DFabricMcEmu= net.minecraft.client.main.Main "], "game": [] },
            "libraries": [
                { "name": "net.fabricmc:sponge-mixin:0.15.4+mixin.0.8.7", "url": "https://meta.gdl.gg/maven/", "include_in_classpath": true },
                { "name": format!("net.fabricmc:intermediary:{DUMMY}"), "url": "https://meta.gdl.gg/maven/", "include_in_classpath": true },
                { "name": "net.fabricmc:fabric-loader:0.16.10", "url": "https://meta.gdl.gg/maven/", "include_in_classpath": true }
            ],
            "type": "release"
        }))
        .expect("template")
    }

    /// The game's own version file, shortened: 1.8.9 has no `arguments`.
    fn game(id: &str, minecraft_arguments: Option<&str>) -> VersionInfo {
        let mut version = serde_json::json!({
            "assetIndex": { "id": "1.8", "sha1": "f6ad102bcaa53b1a58358f16e376d548d44933ec", "size": 78494, "totalSize": 114885064, "url": "https://launchermeta.mojang.com/v1/packages/f6ad102bcaa53b1a58358f16e376d548d44933ec/1.8.json" },
            "assets": "1.8",
            "downloads": {},
            "id": id,
            "libraries": [],
            "mainClass": "net.minecraft.client.main.Main",
            "minimumLauncherVersion": 14,
            "releaseTime": "2015-12-03T09:24:39+00:00",
            "time": "2015-12-03T09:24:39+00:00",
            "type": "release"
        });
        if let Some(arguments) = minecraft_arguments {
            version["minecraftArguments"] = arguments.into();
        }
        serde_json::from_value(version).expect("game")
    }

    const ARGS_1_8_9: &str = "--username ${auth_player_name} --version ${version_name} --gameDir ${game_directory} --assetsDir ${assets_root} --assetIndex ${assets_index_name} --uuid ${auth_uuid} --accessToken ${auth_access_token} --userProperties ${user_properties} --userType ${user_type}";

    #[test]
    fn legacy_fabric_is_only_the_game_versions_fabric_makes_no_mappings_for() {
        for legacy in ["1.8.9", "1.12.2", "1.13.2", "1.7.10", "1.3", "1.8.2-pre7"] {
            assert!(is_legacy_fabric_game(legacy), "{legacy}");
        }
        // Fabric's first and some of its versions, and 1.13 and 1.13.1,
        // which neither makes mappings for.
        for fabric in [
            "18w43b",
            "1.14",
            "1.14.4",
            "1.16.5",
            "1.20.1",
            "1.21.4",
            "1.21.10",
            "24w14potato_original",
            "1.13",
            "1.13.1",
            "",
            "1.8.9 ",
        ] {
            assert!(!is_legacy_fabric_game(fabric), "{fabric}");
        }
    }

    /// Every game version the metadata server served Fabric for on 2026-12-11.
    const FABRIC_GAME_VERSIONS: &str = include_str!("../../../fixtures/fabric_game_versions.txt");

    #[test]
    fn a_fabric_game_version_gets_the_template_filled_in_and_nothing_else() {
        let served: Vec<&str> = FABRIC_GAME_VERSIONS.lines().collect();
        assert!(served.len() > 500 && served.contains(&"1.21.4") && served.contains(&"18w43b"));
        for release in served.into_iter().chain(["1.13", "1.13.1"]) {
            let profile = loader_profile(&template(), release, DUMMY, Some("--ignored"));
            let filled = replace_template(&template(), release, DUMMY);
            assert_eq!(
                serde_json::to_value(&profile).unwrap(),
                serde_json::to_value(&filled).unwrap(),
                "{release}"
            );
        }
    }

    #[test]
    fn a_legacy_fabric_game_takes_legacy_fabric_mappings_and_keeps_its_launch_arguments() {
        let profile = loader_profile(&template(), "1.8.9", DUMMY, Some(ARGS_1_8_9));
        let names: Vec<(String, Option<String>)> = profile
            .libraries
            .iter()
            .map(|library| (library.name.to_string(), library.url.clone()))
            .collect();
        assert_eq!(
            names,
            [
                (
                    "net.fabricmc:sponge-mixin:0.15.4+mixin.0.8.7".to_string(),
                    Some("https://meta.gdl.gg/maven/".to_string())
                ),
                (
                    "net.legacyfabric:intermediary:1.8.9".to_string(),
                    Some("https://maven.legacyfabric.net/".to_string())
                ),
                (
                    "net.fabricmc:fabric-loader:0.16.10".to_string(),
                    Some("https://meta.gdl.gg/maven/".to_string())
                ),
            ]
        );
        assert_eq!(
            profile.main_class.as_deref(),
            Some("net.fabricmc.loader.impl.launch.knot.KnotClient")
        );

        let merged =
            daedalus::modded::merge_partial_version(profile, game("1.8.9", Some(ARGS_1_8_9)));
        assert!(merged.arguments.is_none(), "{:?}", merged.arguments);
        assert_eq!(merged.minecraft_arguments.as_deref(), Some(ARGS_1_8_9));
        assert_eq!(
            merged.main_class,
            "net.fabricmc.loader.impl.launch.knot.KnotClient"
        );
        assert_eq!(merged.id, "fabric-loader-0.16.10-1.8.9");
    }
}
