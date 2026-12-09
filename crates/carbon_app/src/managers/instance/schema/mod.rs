use std::{path::PathBuf, sync::Arc};

use serde::{Deserialize, Serialize};

use crate::{domain::instance::info, managers::AppInner};

mod v1;

pub use v1::InstanceUnknownKeys;

#[derive(Serialize, Deserialize)]
#[serde(tag = "_version")]
enum InstanceConfig {
    #[serde(rename = "1")]
    V1(v1::Instance),
}

pub async fn parse_and_update_instance_config(
    app: Arc<AppInner>,
    config_str: &str,
    config_path: PathBuf,
) -> anyhow::Result<info::Instance> {
    let mut config = parse_instance_config(config_str)?;

    let file = make_instance_file(&config)?;

    if file.json != config_str {
        crate::util::durable::write_file_atomic(
            &app.settings_manager().runtime_path.get_temp(),
            config_path,
            file.json.as_bytes(),
        )
        .await?;
    }
    file.on_disk(&mut config);

    Ok(config)
}

/// Whether `config_str` is valid JSON whose `_version` is a whole number
/// above 1, i.e. a format written by a newer build.
///
/// A `_version` counts when it is a JSON string made only of ASCII digits
/// (`"2"`, `"02"`) or a JSON integer (`2`), and the value, as a `u64`, is
/// above 1. Anything else does not: text that is not a number (`"abc"`, `""`,
/// `"1.5"`, `"-2"`, `"+2"`, `" 2"`), fractions (`2.0`), negatives, zero, one,
/// a value too large for `u64`, a missing `_version`, and text that is not
/// valid JSON, and a top level that is not an object, or an object with
/// the key repeated. Only meant for a file the normal parse has already rejected.
pub fn is_newer_format(config_str: &str) -> bool {
    #[derive(Deserialize)]
    struct VersionOnly {
        #[serde(rename = "_version")]
        version: Option<serde_json::Value>,
    }

    // A derived struct also reads a JSON array as a sequence of its fields,
    // so `["2"]` would pass for a version. Only an object can be a config
    // (valid JSON starting with `{` is an object). A repeated `_version` key
    // is still refused: the derived struct reports it as a duplicate field.
    if !config_str.trim_start().starts_with('{') {
        return false;
    }

    let Ok(VersionOnly {
        version: Some(version),
    }) = serde_json::from_str(config_str)
    else {
        return false;
    };

    let number = match &version {
        serde_json::Value::Number(number) => number.as_u64(),
        serde_json::Value::String(text)
            if !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit()) =>
        {
            text.parse::<u64>().ok()
        }
        _ => None,
    };

    number.is_some_and(|number| number > 1)
}

pub fn parse_instance_config(config_str: &str) -> Result<info::Instance, serde_json::Error> {
    let config = serde_json::from_str::<InstanceConfig>(config_str)?;

    Ok(match config {
        InstanceConfig::V1(config) => config.into(),
    })
}

/// The text of `instance.json` for `info`. A save that keeps `info` in memory
/// afterwards uses `make_instance_file` instead.
pub fn make_instance_config(info: info::Instance) -> Result<String, serde_json::Error> {
    Ok(make_instance_file(&info)?.json)
}

/// The `instance.json` of an instance in memory, ready to be written.
#[must_use]
pub struct InstanceFile {
    pub json: String,
    unknown_keys: InstanceUnknownKeys,
}

impl InstanceFile {
    /// Once `json` is on disk: `info` keeps the unknown keys it holds and no
    /// others, so the keys of a part that was removed do not come back when
    /// a part is added there later. Not called when the write failed, so the
    /// instance then keeps what the file on disk still holds.
    pub fn on_disk(self, info: &mut info::Instance) {
        info.unknown_keys = self.unknown_keys;
    }
}

pub fn make_instance_file(info: &info::Instance) -> Result<InstanceFile, serde_json::Error> {
    let config = InstanceConfig::V1(info.clone().into());
    let json = serde_json::to_string_pretty(&config)?;
    let InstanceConfig::V1(mut written) = config;
    Ok(InstanceFile {
        json,
        unknown_keys: InstanceUnknownKeys::take_from(&mut written),
    })
}

#[cfg(test)]
mod tests {
    use super::is_newer_format;

    fn with_version(version: &str) -> String {
        format!(r#"{{ "_version": {version}, "name": "x" }}"#)
    }

    #[test]
    fn a_whole_number_above_one_is_a_newer_format_as_text_or_number() {
        for version in [
            r#""2""#,
            "2",
            r#""02""#,
            r#""10""#,
            "10",
            r#""18446744073709551615""#,
            "18446744073709551615",
        ] {
            assert!(is_newer_format(&with_version(version)), "{version}");
        }
    }

    #[test]
    fn a_version_that_is_not_a_whole_number_above_one_is_not_a_newer_format() {
        for version in [
            r#""1""#,
            "1",
            r#""01""#,
            r#""0""#,
            "0",
            "-2",
            r#""-2""#,
            r#""+2""#,
            r#""1.5""#,
            r#""2.0""#,
            "1.5",
            "2.0",
            "2e3",
            r#""abc""#,
            r#""""#,
            r#"" 2""#,
            r#""2 ""#,
            "null",
            "true",
            "[2]",
            r#"{ "v": 2 }"#,
            "18446744073709551616",
            r#""18446744073709551616""#,
        ] {
            assert!(!is_newer_format(&with_version(version)), "{version}");
        }
    }

    #[test]
    fn text_without_a_readable_version_is_not_a_newer_format() {
        for text in [
            r#"{ "name": "x" }"#,
            "[]",
            "2",
            "",
            r#"{ "_version": "2", "#,
            r#"{ "_version": "2" "name": "x" }"#,
            r#"_version: "2""#,
            r#"["2"]"#,
            "[2]",
            r#"[ "2", "x" ]"#,
            r#""2""#,
            "null",
            r#"{ "_version": "2", "_version": "3" }"#,
            r#"{ "_version": "1", "_version": "2" }"#,
            r#"{ "config": { "_version": "2" } }"#,
            r#"{ "list": [{ "_version": 2 }] }"#,
        ] {
            assert!(!is_newer_format(text), "{text}");
        }
    }

    use super::*;
    use std::collections::HashSet;

    const BEFORE_THE_JAVA_FLOOR: &str = r#"{
        "_version": "1",
        "name": "Old",
        "game_configuration": {
            "version": { "release": "1.20.1", "modloaders": [] },
            "java_override": { "Path": "/opt/jdk-21/bin/java" }
        }
    }"#;

    #[test]
    fn the_java_floor_persists_and_older_configs_load_without_one() {
        let mut config = parse_instance_config(BEFORE_THE_JAVA_FLOOR).unwrap();
        assert_eq!(config.game_configuration.java_floor, None);
        assert!(
            !make_instance_config(config.clone())
                .unwrap()
                .contains("java_floor")
        );

        config.game_configuration.java_floor = Some(21);
        let saved = make_instance_config(config).unwrap();
        assert_eq!(
            parse_instance_config(&saved)
                .unwrap()
                .game_configuration
                .java_floor,
            Some(21)
        );
    }

    /// Every optional section, with a Curseforge pack and one modloader (a
    /// set of several is written in no fixed order).
    const FULL_CURSEFORGE: &str = r#"{
        "_version": "1",
        "name": "Full",
        "icon": "icon.png",
        "created_at": "2024-01-02T03:04:05Z",
        "updated_at": "2024-02-03T04:05:06Z",
        "last_played": "2024-03-04T05:06:07Z",
        "seconds_played": 3600,
        "modpack": { "platform": "Curseforge", "project_id": 123, "file_id": 456, "locked": true },
        "game_configuration": {
            "version": { "release": "1.20.1", "modloaders": [{ "type": "Forge", "version": "47.3.0" }] },
            "global_java_args": false,
            "extra_java_args": "-Dfoo=bar",
            "memory": { "min_mb": 1024, "max_mb": 4096 },
            "game_resolution": "custom:1920x1080",
            "java_override": { "Profile": "legacy" },
            "java_floor": 17
        },
        "pre_launch_hook": "echo pre",
        "post_exit_hook": "echo post",
        "wrapper_command": "gamemoderun",
        "mod_sources": {
            "channels": [
                { "channel": "Stable", "allow_updates": true },
                { "channel": "Beta", "allow_updates": false }
            ],
            "platform_blacklist": ["Modrinth"]
        },
        "notes": "some notes"
    }"#;

    /// The other variants: a Modrinth pack, a custom version, a standard
    /// resolution and a Java path.
    const FULL_MODRINTH_CUSTOM: &str = r#"{
        "_version": "1",
        "name": "Other",
        "icon": null,
        "created_at": "2024-01-02T03:04:05Z",
        "updated_at": "2024-01-02T03:04:05Z",
        "last_played": null,
        "seconds_played": 0,
        "modpack": { "platform": "Modrinth", "project_id": "p", "version_id": "v", "locked": false },
        "game_configuration": {
            "version": "custom-version",
            "global_java_args": true,
            "game_resolution": "standard:854x480",
            "java_override": { "Path": null }
        },
        "mod_sources": { "channels": [], "platform_blacklist": [] },
        "notes": ""
    }"#;

    const FULL_CURSEFORGE_WRITTEN: &str = r#"{
  "_version": "1",
  "name": "Full",
  "icon": "icon.png",
  "created_at": "2024-01-02T03:04:05Z",
  "updated_at": "2024-02-03T04:05:06Z",
  "last_played": "2024-03-04T05:06:07Z",
  "seconds_played": 3600,
  "modpack": {
    "platform": "Curseforge",
    "project_id": 123,
    "file_id": 456,
    "locked": true
  },
  "game_configuration": {
    "version": {
      "release": "1.20.1",
      "modloaders": [
        {
          "type": "Forge",
          "version": "47.3.0"
        }
      ]
    },
    "global_java_args": false,
    "extra_java_args": "-Dfoo=bar",
    "memory": {
      "min_mb": 1024,
      "max_mb": 4096
    },
    "game_resolution": "custom:1920x1080",
    "java_override": {
      "Profile": "legacy"
    },
    "java_floor": 17
  },
  "pre_launch_hook": "echo pre",
  "post_exit_hook": "echo post",
  "wrapper_command": "gamemoderun",
  "mod_sources": {
    "channels": [
      {
        "channel": "Stable",
        "allow_updates": true
      },
      {
        "channel": "Beta",
        "allow_updates": false
      }
    ],
    "platform_blacklist": [
      "Modrinth"
    ]
  },
  "notes": "some notes"
}"#;
    const FULL_MODRINTH_CUSTOM_WRITTEN: &str = r#"{
  "_version": "1",
  "name": "Other",
  "icon": null,
  "created_at": "2024-01-02T03:04:05Z",
  "updated_at": "2024-01-02T03:04:05Z",
  "last_played": null,
  "seconds_played": 0,
  "modpack": {
    "platform": "Modrinth",
    "project_id": "p",
    "version_id": "v",
    "locked": false
  },
  "game_configuration": {
    "version": "custom-version",
    "global_java_args": true,
    "game_resolution": "standard:854x480",
    "java_override": {
      "Path": null
    }
  },
  "mod_sources": {
    "channels": [],
    "platform_blacklist": []
  },
  "notes": ""
}"#;
    const BEFORE_THE_JAVA_FLOOR_WRITTEN: &str = r#"{
  "_version": "1",
  "name": "Old",
  "icon": null,
  "created_at": "2024-01-02T03:04:05Z",
  "updated_at": "2024-01-02T03:04:05Z",
  "last_played": null,
  "seconds_played": 0,
  "modpack": null,
  "game_configuration": {
    "version": {
      "release": "1.20.1",
      "modloaders": []
    },
    "global_java_args": true,
    "java_override": {
      "Path": "/opt/jdk-21/bin/java"
    }
  },
  "mod_sources": null,
  "notes": ""
}"#;

    fn fixed_dates(mut config: info::Instance) -> info::Instance {
        let date = "2024-01-02T03:04:05Z".parse().unwrap();
        config.date_created = date;
        config.date_updated = date;
        config
    }

    #[test]
    fn a_file_without_unknown_keys_serialises_exactly_as_before() {
        for (input, written) in [
            (FULL_CURSEFORGE, FULL_CURSEFORGE_WRITTEN),
            (FULL_MODRINTH_CUSTOM, FULL_MODRINTH_CUSTOM_WRITTEN),
        ] {
            let saved = make_instance_config(parse_instance_config(input).unwrap()).unwrap();
            assert_eq!(saved, written);
            // What this build writes it reads back to the same bytes.
            assert_eq!(
                make_instance_config(parse_instance_config(&saved).unwrap()).unwrap(),
                saved
            );
        }
        let saved = make_instance_config(fixed_dates(
            parse_instance_config(BEFORE_THE_JAVA_FLOOR).unwrap(),
        ))
        .unwrap();
        assert_eq!(saved, BEFORE_THE_JAVA_FLOOR_WRITTEN);
        let saved = make_instance_config(parse_instance_config(NO_VERSION).unwrap()).unwrap();
        assert_eq!(saved, NO_VERSION_WRITTEN);
    }

    /// No game version: the one optional section the other files always have.
    const NO_VERSION: &str = r#"{
        "_version": "1",
        "name": "No version",
        "created_at": "2024-01-02T03:04:05Z",
        "updated_at": "2024-01-02T03:04:05Z",
        "game_configuration": { "global_java_args": true, "memory": { "min_mb": 512, "max_mb": 2048 } }
    }"#;

    const NO_VERSION_WRITTEN: &str = r#"{
  "_version": "1",
  "name": "No version",
  "icon": null,
  "created_at": "2024-01-02T03:04:05Z",
  "updated_at": "2024-01-02T03:04:05Z",
  "last_played": null,
  "seconds_played": 0,
  "modpack": null,
  "game_configuration": {
    "global_java_args": true,
    "memory": {
      "min_mb": 512,
      "max_mb": 2048
    }
  },
  "mod_sources": null,
  "notes": ""
}"#;

    /// Keys a newer build wrote, in every object this build reads as a
    /// struct. The ones this build does not know start with `future_`.
    const WITH_NEWER_KEYS: &str = r#"{
        "_version": "1",
        "name": "Pack",
        "future_top": { "z": 1, "a": [1, 2.5, -3, { "y": null, "b": true }], "big": 18446744073709551615 },
        "created_at": "2024-01-02T03:04:05Z",
        "updated_at": "2024-01-02T03:04:05Z",
        "modpack": { "platform": "Modrinth", "future_pack": "y", "project_id": "p", "version_id": "v", "locked": true },
        "game_configuration": {
            "future_game": 7,
            "version": {
                "release": "1.20.1",
                "modloaders": [{ "type": "Fabric", "version": "0.16.0", "future_loader": true }],
                "future_version": "x"
            },
            "memory": { "min_mb": 1024, "max_mb": 4096, "future_memory": { "unit": "MiB" } },
            "java_override": { "Path": "/opt/java" }
        },
        "mod_sources": {
            "channels": [
                { "channel": "Stable", "allow_updates": true, "future_channel": [1] },
                { "channel": "Beta", "allow_updates": false, "future_channel": [2] }
            ],
            "platform_blacklist": [],
            "future_sources": -3
        },
        "future_last": "end"
    }"#;

    /// Where each unknown key of `WITH_NEWER_KEYS` sits.
    const NEWER_KEYS: &[&str] = &[
        "/future_top",
        "/future_last",
        "/modpack/future_pack",
        "/game_configuration/future_game",
        "/game_configuration/version/future_version",
        "/game_configuration/version/modloaders/0/future_loader",
        "/game_configuration/memory/future_memory",
        "/mod_sources/future_sources",
        "/mod_sources/channels/0/future_channel",
        "/mod_sources/channels/1/future_channel",
    ];

    fn json(text: &str) -> serde_json::Value {
        serde_json::from_str(text).unwrap()
    }

    fn assert_newer_keys_kept(saved: &str) {
        let (before, after) = (json(WITH_NEWER_KEYS), json(saved));
        for pointer in NEWER_KEYS {
            assert!(after.pointer(pointer).is_some(), "{pointer} is gone");
            assert_eq!(after.pointer(pointer), before.pointer(pointer), "{pointer}");
        }
    }

    /// JSON read keeping the order of object keys, refusing a key that
    /// appears twice in one object.
    #[derive(Debug)]
    enum Ordered {
        Leaf(serde_json::Value),
        Array(Vec<Ordered>),
        Object(Vec<(String, Ordered)>),
    }

    impl<'de> Deserialize<'de> for Ordered {
        fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
            use serde::de::{Error, MapAccess, SeqAccess};

            struct OrderedVisitor;
            impl<'de> serde::de::Visitor<'de> for OrderedVisitor {
                type Value = Ordered;
                fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                    f.write_str("JSON")
                }
                fn visit_bool<E>(self, v: bool) -> Result<Ordered, E> {
                    Ok(Ordered::Leaf(v.into()))
                }
                fn visit_i64<E>(self, v: i64) -> Result<Ordered, E> {
                    Ok(Ordered::Leaf(v.into()))
                }
                fn visit_u64<E>(self, v: u64) -> Result<Ordered, E> {
                    Ok(Ordered::Leaf(v.into()))
                }
                fn visit_f64<E>(self, v: f64) -> Result<Ordered, E> {
                    Ok(Ordered::Leaf(v.into()))
                }
                fn visit_str<E>(self, v: &str) -> Result<Ordered, E> {
                    Ok(Ordered::Leaf(v.into()))
                }
                fn visit_unit<E>(self) -> Result<Ordered, E> {
                    Ok(Ordered::Leaf(serde_json::Value::Null))
                }
                fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Ordered, A::Error> {
                    let mut items = Vec::new();
                    while let Some(item) = seq.next_element()? {
                        items.push(item);
                    }
                    Ok(Ordered::Array(items))
                }
                fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Ordered, A::Error> {
                    let mut entries: Vec<(String, Ordered)> = Vec::new();
                    while let Some(key) = map.next_key::<String>()? {
                        if entries.iter().any(|(seen, _)| *seen == key) {
                            return Err(A::Error::custom(format!("duplicate key {key}")));
                        }
                        entries.push((key, map.next_value()?));
                    }
                    Ok(Ordered::Object(entries))
                }
            }
            deserializer.deserialize_any(OrderedVisitor)
        }
    }

    impl Ordered {
        fn read(text: &str) -> Self {
            serde_json::from_str(text).unwrap()
        }

        fn get(&self, key: &str) -> &Ordered {
            match self {
                Ordered::Object(entries) => &entries.iter().find(|(k, _)| k == key).unwrap().1,
                _ => panic!("not an object"),
            }
        }

        fn keys(&self) -> Vec<&str> {
            match self {
                Ordered::Object(entries) => entries.iter().map(|(k, _)| k.as_str()).collect(),
                _ => panic!("not an object"),
            }
        }
    }

    #[test]
    fn unknown_keys_survive_a_scan() {
        let saved = make_instance_config(parse_instance_config(WITH_NEWER_KEYS).unwrap()).unwrap();
        assert_newer_keys_kept(&saved);
        // A kept value is written as it was read, its own keys in their order.
        assert_eq!(
            Ordered::read(&saved).get("future_top").keys(),
            ["z", "a", "big"]
        );
        // Written again by the same build, nothing moves.
        assert_eq!(
            make_instance_config(parse_instance_config(&saved).unwrap()).unwrap(),
            saved
        );
    }

    #[test]
    fn unknown_keys_survive_a_settings_change() {
        let mut config = parse_instance_config(WITH_NEWER_KEYS).unwrap();
        config.name = "Renamed".into();
        config.notes = "changed".into();
        config.game_configuration.memory = Some((2048, 8192));
        config.game_configuration.java_override = None;
        if let Some(pack) = &mut config.modpack {
            pack.locked = false;
        }
        if let Some(sources) = &mut config.mod_sources {
            sources.channels[1].allow_updates = true;
        }

        let saved = make_instance_config(config).unwrap();
        assert_newer_keys_kept(&saved);
        let saved = json(&saved);
        assert_eq!(saved["name"], "Renamed");
        assert_eq!(saved["notes"], "changed");
        assert_eq!(saved["game_configuration"]["memory"]["min_mb"], 2048);
        assert_eq!(saved["game_configuration"]["memory"]["max_mb"], 8192);
        assert!(saved["game_configuration"].get("java_override").is_none());
        assert_eq!(saved["modpack"]["locked"], false);
        assert_eq!(saved["mod_sources"]["channels"][1]["allow_updates"], true);
    }

    #[test]
    fn kept_keys_follow_the_known_keys_of_their_object_in_the_order_read() {
        let saved = make_instance_config(parse_instance_config(WITH_NEWER_KEYS).unwrap()).unwrap();
        let saved = Ordered::read(&saved);
        assert_eq!(
            saved.keys(),
            [
                "_version",
                "name",
                "icon",
                "created_at",
                "updated_at",
                "last_played",
                "seconds_played",
                "modpack",
                "game_configuration",
                "mod_sources",
                "notes",
                "future_top",
                "future_last",
            ]
        );
        assert_eq!(
            saved.get("modpack").keys(),
            [
                "platform",
                "project_id",
                "version_id",
                "locked",
                "future_pack"
            ]
        );
        let game = saved.get("game_configuration");
        assert_eq!(
            game.keys(),
            [
                "version",
                "global_java_args",
                "memory",
                "java_override",
                "future_game"
            ]
        );
        assert_eq!(
            game.get("version").keys(),
            ["release", "modloaders", "future_version"]
        );
        assert_eq!(
            game.get("memory").keys(),
            ["min_mb", "max_mb", "future_memory"]
        );
        assert_eq!(
            saved.get("mod_sources").keys(),
            ["channels", "platform_blacklist", "future_sources"]
        );
    }

    #[test]
    fn a_known_key_is_never_duplicated_or_overridden_by_the_kept_ones() {
        let saved = make_instance_config(parse_instance_config(WITH_NEWER_KEYS).unwrap()).unwrap();
        // Refuses a key twice in one object.
        let saved = Ordered::read(&saved);
        assert_eq!(
            saved
                .get("modpack")
                .keys()
                .iter()
                .filter(|key| **key == "platform")
                .count(),
            1
        );

        // A Modrinth link holds a key only a Curseforge link knows; the link
        // then becomes a Curseforge one, which writes that key itself.
        let modrinth =
            WITH_NEWER_KEYS.replace(r#""locked": true"#, r#""locked": true, "file_id": 999"#);
        let mut config = parse_instance_config(&modrinth).unwrap();
        config.modpack = Some(info::ModpackInfo {
            modpack: info::Modpack::Curseforge(info::CurseforgeModpack {
                project_id: 1,
                file_id: 2,
            }),
            locked: true,
        });
        let saved = make_instance_config(config).unwrap();
        let pack = Ordered::read(&saved);
        assert_eq!(
            pack.get("modpack").keys(),
            ["platform", "project_id", "file_id", "locked", "future_pack"]
        );
        let saved = json(&saved);
        assert_eq!(saved["modpack"]["platform"], "Curseforge");
        assert_eq!(saved["modpack"]["file_id"], 2);

        // And back: what the Modrinth link knew is not kept as unknown.
        let mut config = parse_instance_config(
            &make_instance_config(parse_instance_config(&modrinth).unwrap()).unwrap(),
        )
        .unwrap();
        config.modpack = Some(info::ModpackInfo {
            modpack: info::Modpack::Curseforge(info::CurseforgeModpack {
                project_id: 1,
                file_id: 2,
            }),
            locked: true,
        });
        let curseforge = make_instance_config(config).unwrap();
        let mut config = parse_instance_config(&curseforge).unwrap();
        config.modpack = Some(info::ModpackInfo {
            modpack: info::Modpack::Modrinth(info::ModrinthModpack {
                project_id: "q".into(),
                version_id: "w".into(),
            }),
            locked: false,
        });
        let saved = make_instance_config(config).unwrap();
        assert_eq!(
            Ordered::read(&saved).get("modpack").keys(),
            [
                "platform",
                "project_id",
                "version_id",
                "locked",
                "future_pack"
            ]
        );
    }

    #[test]
    fn the_modpack_keys_this_build_knows_are_the_ones_it_writes() {
        for modpack in [
            info::Modpack::Curseforge(info::CurseforgeModpack {
                project_id: 1,
                file_id: 2,
            }),
            info::Modpack::Modrinth(info::ModrinthModpack {
                project_id: "p".into(),
                version_id: "v".into(),
            }),
        ] {
            let pack: v1::ModpackInfo = info::ModpackInfo {
                modpack,
                locked: true,
            }
            .into();
            let written = Ordered::read(&serde_json::to_string(&pack).unwrap());
            assert_eq!(written.keys(), pack.known_keys());
        }
    }

    /// Two modloaders and two channels, each with its own unknown key.
    const TWO_OF_EACH: &str = r#"{
        "_version": "1",
        "name": "Lists",
        "game_configuration": {
            "version": {
                "release": "1.20.1",
                "modloaders": [
                    { "type": "Fabric", "version": "0.16.0", "future_loader": "fabric" },
                    { "type": "Quilt", "version": "0.26.0", "future_loader": "quilt" }
                ]
            }
        },
        "mod_sources": {
            "channels": [
                { "channel": "Stable", "allow_updates": true, "future_channel": "stable" },
                { "channel": "Beta", "allow_updates": true, "future_channel": "beta" }
            ],
            "platform_blacklist": []
        }
    }"#;

    fn modloaders(config: &mut info::Instance) -> &mut HashSet<info::ModLoader> {
        match &mut config.game_configuration.version {
            Some(info::GameVersion::Standard(version)) => &mut version.modloaders,
            _ => panic!("no standard version"),
        }
    }

    fn loader(type_: info::ModLoaderType, version: &str) -> info::ModLoader {
        info::ModLoader {
            type_,
            version: version.into(),
        }
    }

    /// The kept key of each modloader written, by modloader type.
    fn kept_by_loader(saved: &str) -> Vec<(String, Option<serde_json::Value>)> {
        let saved = json(saved);
        let mut kept: Vec<_> = saved["game_configuration"]["version"]["modloaders"]
            .as_array()
            .unwrap()
            .iter()
            .map(|loader| {
                (
                    loader["type"].as_str().unwrap().to_string(),
                    loader.get("future_loader").cloned(),
                )
            })
            .collect();
        kept.sort_by(|a, b| a.0.cmp(&b.0));
        kept
    }

    #[test]
    fn a_modloader_keeps_its_own_unknown_keys_and_no_other() {
        use info::ModLoaderType::{Fabric, Forge, Quilt};
        let changed = |change: &dyn Fn(&mut HashSet<info::ModLoader>)| {
            let mut config = parse_instance_config(TWO_OF_EACH).unwrap();
            change(modloaders(&mut config));
            kept_by_loader(&make_instance_config(config).unwrap())
        };
        let some = |value: &str| Some(serde_json::Value::from(value));

        assert_eq!(
            changed(&|_| {}),
            [
                ("Fabric".into(), some("fabric")),
                ("Quilt".into(), some("quilt"))
            ]
        );
        // A newer build of the same modloader is the same modloader.
        assert_eq!(
            changed(&|loaders| {
                loaders.remove(&loader(Fabric, "0.16.0"));
                loaders.insert(loader(Fabric, "0.16.9"));
            }),
            [
                ("Fabric".into(), some("fabric")),
                ("Quilt".into(), some("quilt"))
            ]
        );
        // Another modloader in its place starts with none.
        assert_eq!(
            changed(&|loaders| {
                loaders.remove(&loader(Quilt, "0.26.0"));
                loaders.insert(loader(Forge, "47.3.0"));
            }),
            [("Fabric".into(), some("fabric")), ("Forge".into(), None)]
        );
        // A removed modloader takes its keys along.
        assert_eq!(
            changed(&|loaders| {
                loaders.remove(&loader(Fabric, "0.16.0"));
            }),
            [("Quilt".into(), some("quilt"))]
        );
        assert_eq!(changed(&|loaders| loaders.clear()), []);
    }

    #[test]
    fn a_channel_keeps_its_own_unknown_keys_and_no_other() {
        use carbon_platforms::{ModChannel, ModChannelWithUsage};
        let changed = |channels: &[ModChannel]| {
            let mut config = parse_instance_config(TWO_OF_EACH).unwrap();
            config.mod_sources.as_mut().unwrap().channels = channels
                .iter()
                .map(|channel| ModChannelWithUsage {
                    channel: *channel,
                    allow_updates: false,
                })
                .collect();
            let saved = json(&make_instance_config(config).unwrap());
            saved["mod_sources"]["channels"]
                .as_array()
                .unwrap()
                .iter()
                .map(|channel| {
                    (
                        channel["channel"].as_str().unwrap().to_string(),
                        channel.get("future_channel").cloned(),
                    )
                })
                .collect::<Vec<_>>()
        };
        let some = |value: &str| Some(serde_json::Value::from(value));

        // Reordered: each key goes with its channel.
        assert_eq!(
            changed(&[ModChannel::Beta, ModChannel::Stable]),
            [
                ("Beta".into(), some("beta")),
                ("Stable".into(), some("stable"))
            ]
        );
        // Replaced: the new channel starts with none.
        assert_eq!(
            changed(&[ModChannel::Alpha, ModChannel::Beta]),
            [("Alpha".into(), None), ("Beta".into(), some("beta"))]
        );
        // Removed: its key goes with it.
        assert_eq!(
            changed(&[ModChannel::Stable]),
            [("Stable".into(), some("stable"))]
        );
    }

    #[test]
    fn a_replaced_section_keeps_its_unknown_keys_and_a_removed_one_drops_them() {
        let saved_after = |change: &dyn Fn(&mut info::Instance)| {
            let mut config = parse_instance_config(WITH_NEWER_KEYS).unwrap();
            change(&mut config);
            let saved = make_instance_config(config).unwrap();
            // Every result is free of repeated keys.
            Ordered::read(&saved);
            json(&saved)
        };

        // The game version is replaced by another one: the object is still
        // there and keeps its keys; the modloader it no longer has does not.
        let saved = saved_after(&|config| {
            config
                .game_configuration
                .set_version(Some(info::GameVersion::Standard(info::StandardVersion {
                    release: "1.21.1".into(),
                    modloaders: HashSet::new(),
                })))
        });
        assert_eq!(saved["game_configuration"]["version"]["release"], "1.21.1");
        assert_eq!(
            saved["game_configuration"]["version"]["future_version"],
            "x"
        );
        assert_eq!(saved["game_configuration"]["future_game"], 7);
        assert!(!saved.to_string().contains("future_loader"));

        // A custom version, or none, is no object: its keys go.
        for version in [Some(info::GameVersion::Custom("custom".into())), None] {
            let saved =
                saved_after(&|config| config.game_configuration.set_version(version.clone()));
            let text = saved.to_string();
            assert!(!text.contains("future_version") && !text.contains("future_loader"));
            assert_eq!(saved["game_configuration"]["future_game"], 7);
        }

        // The modpack link points at another version: kept. Unlinked: gone.
        let saved = saved_after(&|config| {
            config.modpack = Some(info::ModpackInfo {
                modpack: info::Modpack::Modrinth(info::ModrinthModpack {
                    project_id: "p".into(),
                    version_id: "v2".into(),
                }),
                locked: true,
            })
        });
        assert_eq!(saved["modpack"]["version_id"], "v2");
        assert_eq!(saved["modpack"]["future_pack"], "y");
        let saved = saved_after(&|config| config.modpack = None);
        assert!(saved["modpack"].is_null());
        assert!(!saved.to_string().contains("future_pack"));

        // Memory and mod sources set back to none take their keys along.
        let saved = saved_after(&|config| config.game_configuration.memory = None);
        assert!(saved["game_configuration"].get("memory").is_none());
        assert!(!saved.to_string().contains("future_memory"));
        let saved = saved_after(&|config| config.mod_sources = None);
        assert!(saved["mod_sources"].is_null());
        let text = saved.to_string();
        assert!(!text.contains("future_sources") && !text.contains("future_channel"));

        // The keys of the objects that stay are all still there.
        assert_eq!(saved["future_top"], json(WITH_NEWER_KEYS)["future_top"]);
        assert_eq!(saved["future_last"], "end");
    }

    #[test]
    fn a_value_the_build_cannot_read_still_fails_to_parse() {
        for unreadable in [
            WITH_NEWER_KEYS.replace(r#""type": "Fabric""#, r#""type": "FutureLoader""#),
            WITH_NEWER_KEYS.replace(r#""_version": "1""#, r#""_version": "2""#),
            WITH_NEWER_KEYS.replace(r#""channel": "Beta""#, r#""channel": "Nightly""#),
            WITH_NEWER_KEYS.replace(r#""platform": "Modrinth""#, r#""platform": "Future""#),
            WITH_NEWER_KEYS.replace(r#""min_mb": 1024"#, r#""min_mb": "a lot""#),
        ] {
            assert_ne!(unreadable, WITH_NEWER_KEYS);
            assert!(parse_instance_config(&unreadable).is_err(), "{unreadable}");
        }
    }

    #[test]
    fn odd_unknown_values_are_carried_or_refused_without_a_panic() {
        // Deep, but within what the reader accepts: carried as it is.
        let deep = format!("{}1{}", "[".repeat(100), "]".repeat(100));
        let text = WITH_NEWER_KEYS.replace(
            r#""future_last": "end""#,
            &format!(r#""future_last": {deep}"#),
        );
        let saved = make_instance_config(parse_instance_config(&text).unwrap()).unwrap();
        assert_eq!(json(&saved)["future_last"], json(&deep));

        // Deeper than the reader goes: an error, as before.
        let deeper = format!("{}1{}", "[".repeat(10_000), "]".repeat(10_000));
        let text = WITH_NEWER_KEYS.replace(
            r#""future_last": "end""#,
            &format!(r#""future_last": {deeper}"#),
        );
        assert!(parse_instance_config(&text).is_err());

        // Large: carried whole.
        let many: Vec<String> = (0..20_000).map(|n| format!(r#""k{n}": {n}"#)).collect();
        let large = format!("{{{}}}", many.join(","));
        let text = WITH_NEWER_KEYS.replace(
            r#""future_last": "end""#,
            &format!(r#""future_last": {large}"#),
        );
        let saved = make_instance_config(parse_instance_config(&text).unwrap()).unwrap();
        assert_eq!(json(&saved)["future_last"], json(&large));
        assert_eq!(
            Ordered::read(&saved).get("future_last").keys().len(),
            20_000
        );

        // A key twice in one object is written once, with the last value, as
        // any JSON reader would take it.
        let text = WITH_NEWER_KEYS.replace(
            r#""future_last": "end""#,
            r#""future_last": { "a": 1, "a": 2 }, "future_twice": 1, "future_twice": 2"#,
        );
        let saved = make_instance_config(parse_instance_config(&text).unwrap()).unwrap();
        let ordered = Ordered::read(&saved);
        assert_eq!(ordered.get("future_last").keys(), ["a"]);
        let saved = json(&saved);
        assert_eq!(saved["future_last"]["a"], 2);
        assert_eq!(saved["future_twice"], 2);
    }

    #[tokio::test]
    async fn a_scan_that_rewrites_the_file_leaves_the_unknown_keys_on_disk() {
        let app = crate::setup_managers_for_test().await;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("instance.json");
        std::fs::write(&path, WITH_NEWER_KEYS).unwrap();

        let config =
            parse_and_update_instance_config((*app).clone(), WITH_NEWER_KEYS, path.clone())
                .await
                .unwrap();

        let on_disk = std::fs::read_to_string(&path).unwrap();
        assert_ne!(on_disk, WITH_NEWER_KEYS, "the file was not rewritten");
        assert_newer_keys_kept(&on_disk);
        // The instance in memory writes the same file again.
        assert_eq!(make_instance_config(config).unwrap(), on_disk);
    }

    /// Saves `config` the way the instance manager does: the instance in
    /// memory keeps what the file holds.
    fn save(config: &mut info::Instance) -> String {
        let file = make_instance_file(config).unwrap();
        let json = file.json.clone();
        file.on_disk(config);
        json
    }

    #[test]
    fn a_part_removed_and_added_again_comes_back_without_its_old_unknown_keys() {
        let assert_rest_kept = |saved: &serde_json::Value| {
            assert_eq!(saved["future_top"], json(WITH_NEWER_KEYS)["future_top"]);
            assert_eq!(saved["game_configuration"]["future_game"], 7);
        };

        // Custom memory off, then on again.
        let mut config = parse_instance_config(WITH_NEWER_KEYS).unwrap();
        config.game_configuration.memory = None;
        save(&mut config);
        config.game_configuration.memory = Some((1024, 4096));
        let saved = json(&save(&mut config));
        assert_eq!(saved["game_configuration"]["memory"]["max_mb"], 4096);
        assert!(!saved.to_string().contains("future_memory"));
        assert_rest_kept(&saved);

        // A standard version, a custom one, then the standard one again.
        let mut config = parse_instance_config(WITH_NEWER_KEYS).unwrap();
        config
            .game_configuration
            .set_version(Some(info::GameVersion::Custom("custom".into())));
        save(&mut config);
        config
            .game_configuration
            .set_version(Some(info::GameVersion::Standard(info::StandardVersion {
                release: "1.20.1".into(),
                modloaders: [loader(info::ModLoaderType::Fabric, "0.16.0")].into(),
            })));
        let saved = json(&save(&mut config));
        assert_eq!(saved["game_configuration"]["version"]["release"], "1.20.1");
        let text = saved.to_string();
        assert!(!text.contains("future_version") && !text.contains("future_loader"));
        assert_rest_kept(&saved);

        // The modpack unlinked, then another one linked.
        let mut config = parse_instance_config(WITH_NEWER_KEYS).unwrap();
        config.modpack = None;
        save(&mut config);
        config.modpack = Some(info::ModpackInfo {
            modpack: info::Modpack::Modrinth(info::ModrinthModpack {
                project_id: "other".into(),
                version_id: "w".into(),
            }),
            locked: true,
        });
        let saved = json(&save(&mut config));
        assert_eq!(saved["modpack"]["project_id"], "other");
        assert!(!saved.to_string().contains("future_pack"));
        assert_rest_kept(&saved);

        // Mod sources off, then on again.
        let mut config = parse_instance_config(WITH_NEWER_KEYS).unwrap();
        let sources = config.mod_sources.take();
        save(&mut config);
        config.mod_sources = sources;
        let text = save(&mut config);
        assert!(!text.contains("future_sources") && !text.contains("future_channel"));
        assert_rest_kept(&json(&text));
    }

    /// The kept key of each modloader written, by type and version.
    fn kept_by_version(saved: &str) -> Vec<(String, String, Option<serde_json::Value>)> {
        let saved = json(saved);
        let mut kept: Vec<_> = saved["game_configuration"]["version"]["modloaders"]
            .as_array()
            .unwrap()
            .iter()
            .map(|loader| {
                (
                    loader["type"].as_str().unwrap().to_string(),
                    loader["version"].as_str().unwrap().to_string(),
                    loader.get("future_loader").cloned(),
                )
            })
            .collect();
        kept.sort_by(|a, b| (&a.0, &a.1).cmp(&(&b.0, &b.1)));
        kept
    }

    const TWO_FABRICS: &str = r#"{
        "_version": "1",
        "name": "Fabrics",
        "game_configuration": {
            "version": {
                "release": "1.20.1",
                "modloaders": [
                    { "type": "Fabric", "version": "0.15.0" },
                    { "type": "Fabric", "version": "0.16.0", "future_loader": "b" }
                ]
            }
        }
    }"#;

    #[test]
    fn a_modloader_without_unknown_keys_does_not_take_those_of_a_removed_one() {
        use info::ModLoaderType::Fabric;
        let config = parse_instance_config(TWO_FABRICS).unwrap();
        let fabric = |version: &str, kept: Option<&str>| {
            (
                "Fabric".to_string(),
                version.to_string(),
                kept.map(serde_json::Value::from),
            )
        };

        assert_eq!(
            kept_by_version(&make_instance_config(config.clone()).unwrap()),
            [fabric("0.15.0", None), fabric("0.16.0", Some("b"))]
        );

        let mut removed = config.clone();
        modloaders(&mut removed).remove(&loader(Fabric, "0.16.0"));
        assert_eq!(
            kept_by_version(&make_instance_config(removed).unwrap()),
            [fabric("0.15.0", None)]
        );
    }

    #[test]
    fn two_modloaders_of_one_type_that_both_change_pair_up_in_version_order() {
        use info::ModLoaderType::Fabric;
        let text = TWO_FABRICS.replace(
            r#"{ "type": "Fabric", "version": "0.15.0" }"#,
            r#"{ "type": "Fabric", "version": "0.15.0", "future_loader": "a" }"#,
        );
        let fabric = |version: &str, kept: &str| {
            (
                "Fabric".to_string(),
                version.to_string(),
                Some(serde_json::Value::from(kept)),
            )
        };
        for _ in 0..20 {
            let mut config = parse_instance_config(&text).unwrap();
            let loaders = modloaders(&mut config);
            loaders.clear();
            loaders.insert(loader(Fabric, "0.18.0"));
            loaders.insert(loader(Fabric, "0.17.0"));
            assert_eq!(
                kept_by_version(&make_instance_config(config).unwrap()),
                [fabric("0.17.0", "a"), fabric("0.18.0", "b")]
            );
        }
    }

    /// The kept key of each channel written, in order.
    fn kept_by_channel(text: &str) -> Vec<(String, Option<serde_json::Value>)> {
        let saved = json(&make_instance_config(parse_instance_config(text).unwrap()).unwrap());
        saved["mod_sources"]["channels"]
            .as_array()
            .unwrap()
            .iter()
            .map(|channel| {
                (
                    channel["channel"].as_str().unwrap().to_string(),
                    channel.get("future_channel").cloned(),
                )
            })
            .collect()
    }

    fn with_channels(channels: &str) -> String {
        format!(
            r#"{{ "_version": "1", "name": "Channels", "game_configuration": {{}},
            "mod_sources": {{ "channels": [{channels}], "platform_blacklist": [] }} }}"#
        )
    }

    #[test]
    fn a_repeated_channel_keeps_the_unknown_keys_of_its_own_place() {
        let stable = |kept: Option<&str>| ("Stable".to_string(), kept.map(serde_json::Value::from));

        assert_eq!(
            kept_by_channel(&with_channels(
                r#"{ "channel": "Stable", "allow_updates": true },
                { "channel": "Stable", "allow_updates": true, "future_channel": "A" }"#
            )),
            [stable(None), stable(Some("A"))]
        );
        assert_eq!(
            kept_by_channel(&with_channels(
                r#"{ "channel": "Stable", "allow_updates": true, "future_channel": "A" },
                { "channel": "Stable", "allow_updates": true, "future_channel": "B" },
                { "channel": "Stable", "allow_updates": true, "future_channel": "C" }"#
            )),
            [stable(Some("A")), stable(Some("B")), stable(Some("C"))]
        );
    }
}
