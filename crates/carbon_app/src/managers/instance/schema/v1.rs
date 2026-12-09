//! The `instance.json` this build reads and writes.
//!
//! Keys this build does not know are written back as they were read, so a
//! setting a newer build added survives a trip through an older one. Every
//! struct here that sits in the file as a JSON object ends with
//!
//! ```ignore
//! #[serde(flatten)]
//! pub unknown: UnknownKeys,
//! ```
//!
//! and has a place in `InstanceUnknownKeys`, filled by `take_from` and put
//! back by `put_into`. A struct added here needs all three, and a `future_`
//! key of its own in `WITH_NEWER_KEYS` of the schema tests. A struct that is
//! an element of a list also needs a rule in `put_into` for which element
//! written gets the keys of which element read. A struct whose
//! keys share an object with another one (the platform of a modpack link)
//! has none of its own: the object it sits in keeps them.

use chrono::{DateTime, Utc};
use serde::de::{self, MapAccess, SeqAccess, Visitor};
use serde::ser::{SerializeMap, SerializeSeq};
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use std::collections::{HashMap, HashSet};
use std::fmt;
use std::mem::take;

fn get_current_datetime() -> DateTime<Utc> {
    Utc::now()
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct Instance {
    pub name: String,
    #[serde(default)]
    pub icon: InstanceIcon,
    #[serde(default = "get_current_datetime")]
    pub created_at: DateTime<Utc>,
    #[serde(default = "get_current_datetime")]
    pub updated_at: DateTime<Utc>,
    #[serde(default)]
    pub last_played: Option<DateTime<Utc>>,
    #[serde(default)]
    pub seconds_played: u32,
    #[serde(default)]
    pub modpack: Option<ModpackInfo>,
    pub game_configuration: GameConfig,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pre_launch_hook: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub post_exit_hook: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wrapper_command: Option<String>,
    #[serde(default)]
    pub mod_sources: Option<ModSources>,
    #[serde(default)]
    pub notes: String,
    #[serde(flatten)]
    pub unknown: UnknownKeys,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(untagged)]
pub enum InstanceIcon {
    Default,
    RelativePath(String),
}

impl Default for InstanceIcon {
    fn default() -> Self {
        Self::Default
    }
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ModpackInfo {
    #[serde(flatten)]
    pub modpack: Modpack,
    #[serde(default)]
    pub locked: bool,
    /// Also sees the keys of `modpack`, which is flattened too: `known_keys`
    /// are taken out of it.
    #[serde(flatten)]
    pub unknown: UnknownKeys,
}

impl ModpackInfo {
    /// The keys this build writes for this link.
    pub(super) fn known_keys(&self) -> &'static [&'static str] {
        match self.modpack {
            Modpack::Curseforge(_) => &["platform", "project_id", "file_id", "locked"],
            Modpack::Modrinth(_) => &["platform", "project_id", "version_id", "locked"],
        }
    }
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(tag = "platform")]
pub enum Modpack {
    Curseforge(CurseforgeModpack),
    Modrinth(ModrinthModpack),
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct CurseforgeModpack {
    pub project_id: u32,
    pub file_id: u32,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ModrinthModpack {
    pub project_id: String,
    pub version_id: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub enum ModPlatform {
    Curseforge,
    Modrinth,
}

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq)]
pub enum ModChannel {
    Alpha,
    Beta,
    Stable,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ModChannelWithUsage {
    pub channel: ModChannel,
    pub allow_updates: bool,
    #[serde(flatten)]
    pub unknown: UnknownKeys,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(tag = "type", content = "value")]
pub enum GameResolution {
    Standard(u16, u16),
    Custom(u16, u16),
}

fn serialize_resolution<S>(
    game_resolution: &Option<GameResolution>,
    serializer: S,
) -> Result<S::Ok, S::Error>
where
    S: Serializer,
{
    match game_resolution {
        Some(GameResolution::Standard(width, height)) => {
            serializer.serialize_str(&format!("standard:{}x{}", width, height))
        }
        Some(GameResolution::Custom(width, height)) => {
            serializer.serialize_str(&format!("custom:{}x{}", width, height))
        }
        None => serializer.serialize_none(),
    }
}

// Custom deserialization function for GameResolution
fn deserialize_resolution<'de, D>(deserializer: D) -> Result<Option<GameResolution>, D::Error>
where
    D: Deserializer<'de>,
{
    struct ResolutionVisitor;

    impl<'de> Visitor<'de> for ResolutionVisitor {
        type Value = Option<GameResolution>;

        fn expecting(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
            formatter.write_str("a game_resolution string in the format `type:widthxheight`")
        }

        fn visit_str<E>(self, value: &str) -> Result<Option<GameResolution>, E>
        where
            E: de::Error,
        {
            let parts: Vec<&str> = value.split(':').collect();
            if parts.len() != 2 {
                return Err(E::custom("invalid format"));
            }

            let size_parts: Vec<&str> = parts[1].split('x').collect();
            if size_parts.len() != 2 {
                return Err(E::custom("invalid size format"));
            }

            let width: u16 = size_parts[0].parse().map_err(de::Error::custom)?;
            let height: u16 = size_parts[1].parse().map_err(de::Error::custom)?;

            match parts[0] {
                "standard" => Ok(Some(GameResolution::Standard(width, height))),
                "custom" => Ok(Some(GameResolution::Custom(width, height))),
                _ => Err(E::custom("unknown game_resolution type")),
            }
        }
    }

    deserializer.deserialize_str(ResolutionVisitor)
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub enum JavaOverride {
    Profile(Option<String>),
    Path(Option<String>),
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct GameConfig {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<GameVersion>,
    #[serde(default = "default_global_java_args")]
    pub global_java_args: bool,
    #[serde(default)]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub extra_java_args: Option<String>,
    #[serde(default)]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub memory: Option<MemoryRange>,
    #[serde(default)]
    #[serde(deserialize_with = "deserialize_resolution")]
    #[serde(serialize_with = "serialize_resolution")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub game_resolution: Option<GameResolution>,
    #[serde(default)]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub java_override: Option<JavaOverride>,
    /// See `info::GameConfig::java_floor`. Configs from before it read as
    /// none.
    #[serde(default)]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub java_floor: Option<u8>,
    #[serde(flatten)]
    pub unknown: UnknownKeys,
}

fn default_global_java_args() -> bool {
    true
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(untagged)]
pub enum GameVersion {
    Standard(StandardVersion),
    Custom(String),
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct StandardVersion {
    pub release: String,
    #[serde(default)]
    pub modloaders: HashSet<ModLoader>,
    #[serde(flatten)]
    pub unknown: UnknownKeys,
}

#[derive(Debug, Serialize, Deserialize, PartialEq, Eq, Hash, Clone)]
pub struct ModLoader {
    #[serde(rename = "type")]
    pub type_: ModLoaderType,
    pub version: String,
    #[serde(flatten)]
    pub unknown: UnknownKeys,
}

#[derive(Debug, Serialize, Deserialize, PartialEq, Eq, Hash, Clone)]
pub enum ModLoaderType {
    Neoforge,
    Forge,
    Fabric,
    Quilt,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct MemoryRange {
    pub min_mb: u16,
    pub max_mb: u16,
    #[serde(flatten)]
    pub unknown: UnknownKeys,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ModSources {
    pub channels: Vec<ModChannelWithUsage>,
    pub platform_blacklist: Vec<ModPlatform>,
    #[serde(flatten)]
    pub unknown: UnknownKeys,
}

/// The keys of one JSON object that this build does not know, with their
/// values, in the order they were read. It is the last field of its struct
/// and flattened, so the keys are written after the known keys of the same
/// object, in that order, and a struct without any writes exactly what it
/// wrote before they were kept.
///
/// It takes no part in comparing: two modloaders that differ only in keys
/// this build does not know are one modloader, as they were before.
#[derive(Clone, Default)]
pub struct UnknownKeys(Vec<(String, KeptValue)>);

impl UnknownKeys {
    fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    fn without(mut self, known: &[&str]) -> Self {
        self.0.retain(|(key, _)| !known.contains(&key.as_str()));
        self
    }
}

impl PartialEq for UnknownKeys {
    fn eq(&self, _: &Self) -> bool {
        true
    }
}

impl Eq for UnknownKeys {}

impl std::hash::Hash for UnknownKeys {
    fn hash<H: std::hash::Hasher>(&self, _: &mut H) {}
}

/// Names the keys only: a kept value can be large.
impl fmt::Debug for UnknownKeys {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_list()
            .entries(self.0.iter().map(|(key, _)| key))
            .finish()
    }
}

impl Serialize for UnknownKeys {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serialize_entries(&self.0, serializer)
    }
}

impl<'de> Deserialize<'de> for UnknownKeys {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        deserializer
            .deserialize_map(KeptValueVisitor)
            .map(|value| match value {
                KeptValue::Object(entries) => Self(entries),
                _ => Self::default(),
            })
    }
}

/// A JSON value kept as it was read: unlike `serde_json::Value`, whose
/// objects sort their keys in this build, an object keeps its key order.
/// Numbers are `serde_json::Number`s: an integer in the i64 or u64 range is
/// kept exactly, but one outside it is read as a float and written back as
/// that float, a different value; a float may be written with other digits
/// for the same value (`1e2` as `100.0`).
#[derive(Clone)]
pub enum KeptValue {
    Null,
    Bool(bool),
    Number(serde_json::Number),
    String(String),
    Array(Vec<KeptValue>),
    Object(Vec<(String, KeptValue)>),
}

fn serialize_entries<S: Serializer>(
    entries: &[(String, KeptValue)],
    serializer: S,
) -> Result<S::Ok, S::Error> {
    let mut map = serializer.serialize_map(Some(entries.len()))?;
    for (key, value) in entries {
        map.serialize_entry(key, value)?;
    }
    map.end()
}

impl Serialize for KeptValue {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::Null => serializer.serialize_unit(),
            Self::Bool(value) => serializer.serialize_bool(*value),
            Self::Number(value) => value.serialize(serializer),
            Self::String(value) => serializer.serialize_str(value),
            Self::Array(items) => {
                let mut seq = serializer.serialize_seq(Some(items.len()))?;
                for item in items {
                    seq.serialize_element(item)?;
                }
                seq.end()
            }
            Self::Object(entries) => serialize_entries(entries, serializer),
        }
    }
}

impl<'de> Deserialize<'de> for KeptValue {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        deserializer.deserialize_any(KeptValueVisitor)
    }
}

struct KeptValueVisitor;

impl<'de> Visitor<'de> for KeptValueVisitor {
    type Value = KeptValue;

    fn expecting(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        formatter.write_str("any JSON value")
    }

    fn visit_bool<E>(self, value: bool) -> Result<KeptValue, E> {
        Ok(KeptValue::Bool(value))
    }

    fn visit_i64<E>(self, value: i64) -> Result<KeptValue, E> {
        Ok(KeptValue::Number(value.into()))
    }

    fn visit_u64<E>(self, value: u64) -> Result<KeptValue, E> {
        Ok(KeptValue::Number(value.into()))
    }

    fn visit_f64<E: de::Error>(self, value: f64) -> Result<KeptValue, E> {
        serde_json::Number::from_f64(value)
            .map(KeptValue::Number)
            .ok_or_else(|| E::custom("not a JSON number"))
    }

    fn visit_str<E>(self, value: &str) -> Result<KeptValue, E> {
        Ok(KeptValue::String(value.to_owned()))
    }

    fn visit_string<E>(self, value: String) -> Result<KeptValue, E> {
        Ok(KeptValue::String(value))
    }

    fn visit_unit<E>(self) -> Result<KeptValue, E> {
        Ok(KeptValue::Null)
    }

    fn visit_none<E>(self) -> Result<KeptValue, E> {
        Ok(KeptValue::Null)
    }

    fn visit_some<D: Deserializer<'de>>(self, deserializer: D) -> Result<KeptValue, D::Error> {
        KeptValue::deserialize(deserializer)
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<KeptValue, A::Error> {
        let mut items = Vec::new();
        while let Some(item) = seq.next_element()? {
            items.push(item);
        }
        Ok(KeptValue::Array(items))
    }

    /// A key read twice keeps its first place and its last value, so it is
    /// written once, with the value any JSON reader would take.
    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<KeptValue, A::Error> {
        let mut entries: Vec<(String, KeptValue)> = Vec::new();
        let mut places = HashMap::new();
        while let Some(key) = map.next_key::<String>()? {
            let value = map.next_value()?;
            match places.get(&key) {
                Some(&place) => entries[place] = (key, value),
                None => {
                    places.insert(key.clone(), entries.len());
                    entries.push((key, value));
                }
            }
        }
        Ok(KeptValue::Object(entries))
    }
}

/// The unknown keys of a whole `instance.json`, by the object they were read
/// from, kept on the instance in memory so every save writes them back. After
/// a save they are exactly the ones that save wrote (`make_instance_file`).
///
/// An object that is still there when the instance is saved gets its keys
/// back, whatever its known values became; one that is gone (set to none, or
/// a custom version in place of a standard one) is written without them, and
/// they are gone from memory too, so an object added there later starts with
/// none.
///
/// Every element of a list read has a place here, with or without keys of
/// its own, and is matched to at most one element written:
/// - a channel to the first channel left of the same kind, so repeated
///   channels keep the keys of their own place in the list;
/// - a modloader first to one of the same type and version; a modloader of
///   that type whose version changed then takes one of that type left without
///   such a match. An element without keys still counts: it takes its match
///   and gives nothing to another one. When two modloaders of one type both
///   change version at once, which became which cannot be known: they are
///   paired in the order of their version strings, the same on every save.
#[derive(Debug, Clone, Default)]
pub struct InstanceUnknownKeys {
    instance: UnknownKeys,
    modpack: UnknownKeys,
    game_configuration: UnknownKeys,
    version: UnknownKeys,
    /// Sorted by version, so a match never depends on the order of a set.
    modloaders: Vec<(ModLoaderType, String, UnknownKeys)>,
    memory: UnknownKeys,
    mod_sources: UnknownKeys,
    /// In the order of the list.
    channels: Vec<(ModChannel, UnknownKeys)>,
}

impl InstanceUnknownKeys {
    pub(super) fn take_from(instance: &mut Instance) -> Self {
        let mut kept = Self {
            instance: take(&mut instance.unknown),
            ..Self::default()
        };
        if let Some(pack) = &mut instance.modpack {
            kept.modpack = take(&mut pack.unknown).without(pack.known_keys());
        }
        let game = &mut instance.game_configuration;
        kept.game_configuration = take(&mut game.unknown);
        if let Some(GameVersion::Standard(version)) = &mut game.version {
            kept.version = take(&mut version.unknown);
            kept.modloaders = version
                .modloaders
                .iter()
                .map(|loader| {
                    (
                        loader.type_.clone(),
                        loader.version.clone(),
                        loader.unknown.clone(),
                    )
                })
                .collect();
            kept.modloaders.sort_by(|a, b| a.1.cmp(&b.1));
        }
        if let Some(memory) = &mut game.memory {
            kept.memory = take(&mut memory.unknown);
        }
        if let Some(sources) = &mut instance.mod_sources {
            kept.mod_sources = take(&mut sources.unknown);
            kept.channels = sources
                .channels
                .iter_mut()
                .map(|channel| (channel.channel.clone(), take(&mut channel.unknown)))
                .collect();
        }
        kept
    }

    fn put_into(self, instance: &mut Instance) {
        instance.unknown = self.instance;
        if let Some(pack) = &mut instance.modpack {
            // A link that changed platform must not write what it knows twice.
            pack.unknown = self.modpack.without(pack.known_keys());
        }
        let game = &mut instance.game_configuration;
        game.unknown = self.game_configuration;
        if let Some(GameVersion::Standard(version)) = &mut game.version {
            version.unknown = self.version;
            let mut kept = self.modloaders;
            let mut loaders: Vec<ModLoader> = take(&mut version.modloaders).into_iter().collect();
            loaders.sort_by(|a, b| a.version.cmp(&b.version));
            let mut matched = vec![false; loaders.len()];
            for same_version in [true, false] {
                for (loader, matched) in loaders.iter_mut().zip(&mut matched) {
                    if *matched {
                        continue;
                    }
                    let found = kept.iter().position(|(type_, version, _)| {
                        *type_ == loader.type_ && (!same_version || *version == loader.version)
                    });
                    if let Some(found) = found {
                        loader.unknown = kept.remove(found).2;
                        *matched = true;
                    }
                }
            }
            version.modloaders = loaders.into_iter().collect();
        }
        if let Some(memory) = &mut game.memory {
            memory.unknown = self.memory;
        }
        if let Some(sources) = &mut instance.mod_sources {
            sources.unknown = self.mod_sources;
            let mut kept = self.channels;
            for channel in &mut sources.channels {
                if let Some(found) = kept.iter().position(|(read, _)| *read == channel.channel) {
                    channel.unknown = kept.remove(found).1;
                }
            }
        }
    }
}

impl From<Instance> for info::Instance {
    fn from(mut value: Instance) -> Self {
        let unknown_keys = InstanceUnknownKeys::take_from(&mut value);
        Self {
            name: value.name,
            icon: value.icon.into(),
            date_created: value.created_at,
            date_updated: value.updated_at,
            last_played: value.last_played,
            seconds_played: value.seconds_played,
            modpack: value.modpack.map(Into::into),
            game_configuration: value.game_configuration.into(),
            pre_launch_hook: value.pre_launch_hook,
            post_exit_hook: value.post_exit_hook,
            wrapper_command: value.wrapper_command,
            mod_sources: value.mod_sources.map(Into::into),
            notes: value.notes,
            unknown_keys,
        }
    }
}

impl From<info::Instance> for Instance {
    fn from(value: info::Instance) -> Self {
        let mut instance = Self {
            name: value.name,
            icon: value.icon.into(),
            created_at: value.date_created,
            updated_at: value.date_updated,
            last_played: value.last_played,
            seconds_played: value.seconds_played,
            modpack: value.modpack.map(Into::into),
            game_configuration: value.game_configuration.into(),
            pre_launch_hook: value.pre_launch_hook,
            post_exit_hook: value.post_exit_hook,
            wrapper_command: value.wrapper_command,
            mod_sources: value.mod_sources.map(Into::into),
            notes: value.notes,
            unknown: UnknownKeys::default(),
        };
        value.unknown_keys.put_into(&mut instance);
        instance
    }
}

impl From<JavaOverride> for info::JavaOverride {
    fn from(value: JavaOverride) -> Self {
        use JavaOverride as Schema;

        match value {
            Schema::Profile(value) => Self::Profile(value),
            Schema::Path(value) => Self::Path(value),
        }
    }
}

impl From<info::JavaOverride> for JavaOverride {
    fn from(value: info::JavaOverride) -> Self {
        use info::JavaOverride as Info;

        match value {
            Info::Profile(value) => Self::Profile(value),
            Info::Path(value) => Self::Path(value),
        }
    }
}

impl From<InstanceIcon> for info::InstanceIcon {
    fn from(value: InstanceIcon) -> Self {
        use InstanceIcon as Schema;

        match value {
            Schema::Default => Self::Default,
            Schema::RelativePath(path) => Self::RelativePath(path),
        }
    }
}

impl From<info::InstanceIcon> for InstanceIcon {
    fn from(value: info::InstanceIcon) -> Self {
        use info::InstanceIcon as Info;

        match value {
            Info::Default => Self::Default,
            Info::RelativePath(path) => Self::RelativePath(path),
        }
    }
}

impl From<ModpackInfo> for info::ModpackInfo {
    fn from(value: ModpackInfo) -> Self {
        Self {
            modpack: value.modpack.into(),
            locked: value.locked,
        }
    }
}

impl From<info::ModpackInfo> for ModpackInfo {
    fn from(value: info::ModpackInfo) -> Self {
        Self {
            modpack: value.modpack.into(),
            locked: value.locked,
            unknown: UnknownKeys::default(),
        }
    }
}

impl From<Modpack> for info::Modpack {
    fn from(value: Modpack) -> Self {
        match value {
            Modpack::Curseforge(cf) => Self::Curseforge(cf.into()),
            Modpack::Modrinth(mdr) => Self::Modrinth(mdr.into()),
        }
    }
}

impl From<info::Modpack> for Modpack {
    fn from(value: info::Modpack) -> Self {
        match value {
            info::Modpack::Curseforge(cf) => Self::Curseforge(cf.into()),
            info::Modpack::Modrinth(mdr) => Self::Modrinth(mdr.into()),
        }
    }
}

impl From<CurseforgeModpack> for info::CurseforgeModpack {
    fn from(value: CurseforgeModpack) -> Self {
        Self {
            project_id: value.project_id,
            file_id: value.file_id,
        }
    }
}

impl From<info::CurseforgeModpack> for CurseforgeModpack {
    fn from(value: info::CurseforgeModpack) -> Self {
        Self {
            project_id: value.project_id,
            file_id: value.file_id,
        }
    }
}

impl From<ModrinthModpack> for info::ModrinthModpack {
    fn from(value: ModrinthModpack) -> Self {
        Self {
            project_id: value.project_id,
            version_id: value.version_id,
        }
    }
}

impl From<info::ModrinthModpack> for ModrinthModpack {
    fn from(value: info::ModrinthModpack) -> Self {
        Self {
            project_id: value.project_id,
            version_id: value.version_id,
        }
    }
}

impl From<GameConfig> for info::GameConfig {
    fn from(value: GameConfig) -> Self {
        Self {
            version: value.version.map(Into::into),
            global_java_args: value.global_java_args,
            extra_java_args: value.extra_java_args,
            memory: value.memory.map(Into::into),
            game_resolution: value.game_resolution.map(Into::into),
            java_override: value.java_override.map(Into::into),
            java_floor: value.java_floor,
        }
    }
}

impl From<info::GameConfig> for GameConfig {
    fn from(value: info::GameConfig) -> Self {
        Self {
            version: value.version.map(Into::into),
            global_java_args: value.global_java_args,
            extra_java_args: value.extra_java_args,
            memory: value.memory.map(Into::into),
            game_resolution: value.game_resolution.map(Into::into),
            java_override: value.java_override.map(Into::into),
            java_floor: value.java_floor,
            unknown: UnknownKeys::default(),
        }
    }
}

impl From<GameResolution> for info::GameResolution {
    fn from(value: GameResolution) -> Self {
        use GameResolution as Schema;

        match value {
            Schema::Standard(w, h) => Self::Standard(w, h),
            Schema::Custom(w, h) => Self::Custom(w, h),
        }
    }
}

impl From<info::GameResolution> for GameResolution {
    fn from(value: info::GameResolution) -> Self {
        use info::GameResolution as Info;

        match value {
            Info::Standard(w, h) => Self::Standard(w, h),
            Info::Custom(w, h) => Self::Custom(w, h),
        }
    }
}

impl From<GameVersion> for info::GameVersion {
    fn from(value: GameVersion) -> Self {
        use GameVersion as Schema;

        match value {
            Schema::Standard(v) => Self::Standard(v.into()),
            Schema::Custom(v) => Self::Custom(v),
        }
    }
}

impl From<info::GameVersion> for GameVersion {
    fn from(value: info::GameVersion) -> Self {
        use info::GameVersion as Info;

        match value {
            Info::Standard(v) => Self::Standard(v.into()),
            Info::Custom(v) => Self::Custom(v),
        }
    }
}

impl From<StandardVersion> for info::StandardVersion {
    fn from(value: StandardVersion) -> Self {
        Self {
            release: value.release,
            modloaders: value.modloaders.into_iter().map(Into::into).collect(),
        }
    }
}

impl From<info::StandardVersion> for StandardVersion {
    fn from(value: info::StandardVersion) -> Self {
        Self {
            release: value.release,
            modloaders: value.modloaders.into_iter().map(Into::into).collect(),
            unknown: UnknownKeys::default(),
        }
    }
}

impl From<ModLoader> for info::ModLoader {
    fn from(value: ModLoader) -> Self {
        Self {
            type_: value.type_.into(),
            version: value.version,
        }
    }
}

impl From<info::ModLoader> for ModLoader {
    fn from(value: info::ModLoader) -> Self {
        Self {
            type_: value.type_.into(),
            version: value.version,
            unknown: UnknownKeys::default(),
        }
    }
}

impl From<ModLoaderType> for info::ModLoaderType {
    fn from(value: ModLoaderType) -> Self {
        use ModLoaderType as Schema;

        match value {
            Schema::Neoforge => Self::Neoforge,
            Schema::Forge => Self::Forge,
            Schema::Fabric => Self::Fabric,
            Schema::Quilt => Self::Quilt,
        }
    }
}

impl From<info::ModLoaderType> for ModLoaderType {
    fn from(value: info::ModLoaderType) -> Self {
        use info::ModLoaderType as Info;

        match value {
            Info::Neoforge => Self::Neoforge,
            Info::Forge => Self::Forge,
            Info::Fabric => Self::Fabric,
            Info::Quilt => Self::Quilt,
        }
    }
}

impl From<MemoryRange> for (u16, u16) {
    fn from(value: MemoryRange) -> Self {
        (value.min_mb, value.max_mb)
    }
}

impl From<(u16, u16)> for MemoryRange {
    fn from(value: (u16, u16)) -> Self {
        Self {
            min_mb: value.0,
            max_mb: value.1,
            unknown: UnknownKeys::default(),
        }
    }
}

use crate::domain::instance::info;
use crate::mirror_into;

mirror_into!(
    ModPlatform,
    carbon_platforms::ModPlatform,
    |value| match value {
        Other::Curseforge => Self::Curseforge,
        Other::Modrinth => Self::Modrinth,
    }
);

mirror_into!(
    ModChannel,
    carbon_platforms::ModChannel,
    |value| match value {
        Other::Alpha => Self::Alpha,
        Other::Beta => Self::Beta,
        Other::Stable => Self::Stable,
    }
);

impl From<ModChannelWithUsage> for carbon_platforms::ModChannelWithUsage {
    fn from(value: ModChannelWithUsage) -> Self {
        Self {
            channel: value.channel.into(),
            allow_updates: value.allow_updates,
        }
    }
}

impl From<carbon_platforms::ModChannelWithUsage> for ModChannelWithUsage {
    fn from(value: carbon_platforms::ModChannelWithUsage) -> Self {
        Self {
            channel: value.channel.into(),
            allow_updates: value.allow_updates,
            unknown: UnknownKeys::default(),
        }
    }
}

impl From<ModSources> for carbon_platforms::ModSources {
    fn from(value: ModSources) -> Self {
        Self {
            channels: value.channels.into_iter().map(Into::into).collect(),
            platform_blacklist: value
                .platform_blacklist
                .into_iter()
                .map(Into::into)
                .collect(),
        }
    }
}

impl From<carbon_platforms::ModSources> for ModSources {
    fn from(value: carbon_platforms::ModSources) -> Self {
        Self {
            channels: value.channels.into_iter().map(Into::into).collect(),
            platform_blacklist: value
                .platform_blacklist
                .into_iter()
                .map(Into::into)
                .collect(),
            unknown: UnknownKeys::default(),
        }
    }
}
