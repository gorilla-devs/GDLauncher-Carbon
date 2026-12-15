//! The look of a mod's block on the map, read from the instance's mod jars: the model its
//! blockstate names, that model's top texture, averaged. A block the jars do not explain is
//! guessed from its name.

use std::cell::RefCell;
use std::collections::{BTreeSet, HashMap};
use std::fs::{self, File};
use std::io::{BufReader, Read};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::UNIX_EPOCH;

use serde_json::Value;
use sha2::{Digest, Sha256};
use zip::ZipArchive;

use super::colors::{Look, Rgb, guess_look, vanilla_look};
use super::facts::short_hex;

/// Changes every map's revision, so maps painted before are painted again. Raise it when the
/// way a block's look is worked out changes.
const LOOKS_VERSION: u32 = 1;

/// The tints the game gives a grey texture where no biome says otherwise.
const FOLIAGE: Rgb = [0x48, 0xb5, 0x18];
const GRASS: Rgb = [0x91, 0xbd, 0x59];

/// A texture with fewer opaque pixels than this share is a plant's: the map sees through it.
const MIN_COVER: f32 = 0.5;

/// Largest file read out of a jar; anything larger is no model or block texture.
const MAX_ENTRY: u64 = 4 * 1024 * 1024;

/// How many parents a model may have before its chain is given up.
const MAX_CHAIN: usize = 16;

/// Vanilla parent models of things a map sees through.
const SEE_THROUGH_PARENTS: &[&str] = &[
    "block/cross",
    "block/tinted_cross",
    "block/flower_pot_cross",
    "block/crop",
    "block/stem_growth0",
    "block/torch",
    "block/template_torch",
    "block/rail_flat",
    "block/button",
];

/// Which texture of a model shows from above, the first it has.
const TOP_KEYS: &[&str] = &[
    "top", "end", "up", "all", "texture", "cross", "plant", "particle", "side",
];

/// What the mods of an instance are, for a revision: the name, size and time of each jar.
/// An instance without a mods folder has a stamp all the same.
pub(super) fn mods_stamp(mods: &Path) -> String {
    let mut digest = Sha256::new();
    digest.update(format!("looks {LOOKS_VERSION};"));
    for (name, size, modified) in jars(mods) {
        digest.update(format!("{name}:{size}:{modified};"));
    }
    short_hex(digest)
}

/// The enabled jars of `mods` by name, with their sizes and times, in name order.
fn jars(mods: &Path) -> Vec<(String, u64, u128)> {
    let mut jars: Vec<_> = fs::read_dir(mods)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name().into_string().ok()?;
            if !name.to_ascii_lowercase().ends_with(".jar") {
                return None;
            }
            let metadata = fs::metadata(entry.path()).ok()?;
            if !metadata.is_file() {
                return None;
            }
            let modified = metadata
                .modified()
                .ok()
                .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
                .map_or(0, |since| since.as_nanos());
            Some((name, metadata.len(), modified))
        })
        .collect();
    jars.sort();
    jars
}

/// The looks of the mods of each instance, kept while its mods stay as they are.
#[derive(Default)]
pub(crate) struct ModLooksCache {
    instances: Mutex<HashMap<PathBuf, Arc<ModLooks>>>,
}

/// Instances kept at most; past it the others are dropped, to be read again when asked.
const KEPT_INSTANCES: usize = 8;

impl std::fmt::Debug for ModLooksCache {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("ModLooksCache")
    }
}

impl ModLooksCache {
    /// The looks of the mods in `mods` as `stamp` says they are. Blocks: the first asking
    /// after a change lists every jar, and the others wait for it.
    pub(super) fn get(&self, mods: &Path, stamp: &str) -> Arc<ModLooks> {
        let mut instances = self
            .instances
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(looks) = instances.get(mods)
            && looks.stamp == stamp
        {
            return looks.clone();
        }
        let looks = Arc::new(ModLooks::index(mods, stamp));
        if instances.len() >= KEPT_INSTANCES && !instances.contains_key(mods) {
            instances.clear();
        }
        instances.insert(mods.to_owned(), looks.clone());
        looks
    }
}

/// The jars of one instance's mods, and the looks worked out of them so far.
pub(super) struct ModLooks {
    stamp: String,
    /// By namespace, the jars that have an `assets/<namespace>/` folder.
    namespaces: HashMap<String, Vec<PathBuf>>,
    /// By block name; `None` for a block the jars do not explain.
    resolved: Mutex<HashMap<String, Option<Look>>>,
}

impl ModLooks {
    /// Lists the namespaces of every jar of `mods`; a jar that cannot be read is left out.
    fn index(mods: &Path, stamp: &str) -> ModLooks {
        let mut namespaces: HashMap<String, Vec<PathBuf>> = HashMap::new();
        for (name, _, _) in jars(mods) {
            let path = mods.join(name);
            let Ok(archive) = open(&path) else {
                continue;
            };
            let found: BTreeSet<String> = archive
                .file_names()
                .filter_map(|entry| {
                    let entry = entry.ok()?;
                    let (namespace, _) = entry.strip_prefix("assets/")?.split_once('/')?;
                    (namespace != "minecraft" && !namespace.is_empty())
                        .then(|| namespace.to_owned())
                })
                .collect();
            for namespace in found {
                namespaces.entry(namespace).or_default().push(path.clone());
            }
        }
        ModLooks {
            stamp: stamp.to_owned(),
            namespaces,
            resolved: Mutex::new(HashMap::new()),
        }
    }

    /// Reads for one painting: the jars it opens stay open until it is dropped.
    pub(super) fn session(&self) -> Session<'_> {
        Session {
            looks: self,
            open: RefCell::new(HashMap::new()),
        }
    }
}

fn open(path: &Path) -> anyhow::Result<ZipArchive<BufReader<File>>> {
    Ok(ZipArchive::new(BufReader::new(File::open(path)?))?)
}

pub(super) struct Session<'a> {
    looks: &'a ModLooks,
    /// By jar; `None` for one that could not be opened.
    open: RefCell<HashMap<PathBuf, Option<ZipArchive<BufReader<File>>>>>,
}

/// A model as its chain of parents gives it.
#[derive(Default)]
struct Model {
    /// Each texture variable, the nearest model's value.
    textures: HashMap<String, String>,
    /// A face of the model's shape is tinted by the biome.
    tinted: bool,
    /// The vanilla parent the chain ends in, such as `block/leaves`.
    vanilla_parent: Option<String>,
}

impl Session<'_> {
    /// The look of the block `name`: the vanilla table's, then the one its mod's jar gives,
    /// then a guess from its name.
    pub(super) fn look(&self, name: &str) -> Look {
        if let Some(look) = vanilla_look(name) {
            return look;
        }
        let known = self
            .looks
            .resolved
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(name)
            .copied();
        let look = match known {
            Some(look) => look,
            None => {
                let look = self.from_jars(name);
                self.looks
                    .resolved
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .insert(name.to_owned(), look);
                look
            }
        };
        look.unwrap_or_else(|| guess_look(name))
    }

    fn from_jars(&self, name: &str) -> Option<Look> {
        let (namespace, path) = name.split_once(':')?;
        if namespace == "minecraft" || path.contains("..") {
            return None;
        }
        let state = self.json(namespace, &format!("blockstates/{path}.json"))?;
        let model = self.model(&blockstate_model(&state)?)?;
        if model
            .vanilla_parent
            .as_deref()
            .is_some_and(|parent| SEE_THROUGH_PARENTS.contains(&parent))
        {
            return Some(Look::SeeThrough);
        }
        let texture = top_texture(&model.textures)?;
        let (namespace, texture) = reference_of(&texture);
        if namespace == "minecraft" {
            // A vanilla texture, as the table knows its block.
            let block = texture.rsplit('/').next()?;
            return vanilla_look(&format!("minecraft:{block}"));
        }
        let (rgb, cover) = average(&self.bytes(namespace, &format!("textures/{texture}.png"))?)?;
        if cover < MIN_COVER {
            return Some(Look::SeeThrough);
        }
        if !model.tinted {
            return Some(Look::Color(rgb));
        }
        let leaves =
            path.contains("leaves") || model.vanilla_parent.as_deref() == Some("block/leaves");
        let tint = if leaves { FOLIAGE } else { GRASS };
        Some(Look::Color(std::array::from_fn(|i| {
            (u16::from(rgb[i]) * u16::from(tint[i]) / 255) as u8
        })))
    }

    /// The model `reference` names with what its parents add.
    fn model(&self, reference: &str) -> Option<Model> {
        let mut model = Model::default();
        let mut next = Some(reference.to_owned());
        let mut has_elements = false;
        for _ in 0..MAX_CHAIN {
            let Some(current) = next.take() else {
                return Some(model);
            };
            let (namespace, path) = reference_of(&current);
            if namespace == "minecraft" {
                if path == "block/leaves" || path == "block/tinted_cross" {
                    model.tinted = true;
                }
                model.vanilla_parent = Some(path.to_owned());
                return Some(model);
            }
            let json = self.json(namespace, &format!("models/{path}.json"))?;
            if let Some(Value::Object(textures)) = json.get("textures") {
                for (key, value) in textures {
                    if let Value::String(value) = value {
                        model
                            .textures
                            .entry(key.clone())
                            .or_insert_with(|| value.clone());
                    }
                }
            }
            // The nearest model with a shape is the one drawn.
            if !has_elements && let Some(Value::Array(elements)) = json.get("elements") {
                has_elements = true;
                model.tinted |= elements.iter().any(|element| {
                    element
                        .get("faces")
                        .and_then(Value::as_object)
                        .is_some_and(|faces| faces.values().any(|f| f.get("tintindex").is_some()))
                });
            }
            next = json
                .get("parent")
                .and_then(Value::as_str)
                .map(str::to_owned);
        }
        None
    }

    fn json(&self, namespace: &str, path: &str) -> Option<Value> {
        serde_json::from_slice(&self.bytes(namespace, path)?).ok()
    }

    /// The file `assets/<namespace>/<path>` from the first jar of the namespace that has it.
    fn bytes(&self, namespace: &str, path: &str) -> Option<Vec<u8>> {
        let entry = format!("assets/{namespace}/{path}");
        let mut archives = self.open.borrow_mut();
        for jar in self.looks.namespaces.get(namespace)? {
            let Some(archive) = archives
                .entry(jar.clone())
                .or_insert_with(|| open(jar).ok())
            else {
                continue;
            };
            let Ok(file) = archive.by_name(&entry) else {
                continue;
            };
            if file.size() > MAX_ENTRY {
                return None;
            }
            let mut bytes = Vec::new();
            file.take(MAX_ENTRY).read_to_end(&mut bytes).ok()?;
            return Some(bytes);
        }
        None
    }
}

/// The model a blockstate shows: the upright variant when it has one, else its first; the
/// first part of a multipart.
fn blockstate_model(state: &Value) -> Option<String> {
    let model_of = |value: &Value| -> Option<String> {
        let value = match value {
            Value::Array(choices) => choices.first()?,
            other => other,
        };
        value.get("model")?.as_str().map(str::to_owned)
    };
    if let Some(Value::Object(variants)) = state.get("variants") {
        let preferred = variants
            .iter()
            .find(|(key, _)| key.is_empty() || key.contains("axis=y"))
            .or_else(|| variants.iter().next())?;
        return model_of(preferred.1);
    }
    if let Some(Value::Array(parts)) = state.get("multipart") {
        return parts.iter().find_map(|part| model_of(part.get("apply")?));
    }
    None
}

/// The texture of a model that shows from above, its variables followed.
fn top_texture(textures: &HashMap<String, String>) -> Option<String> {
    let mut texture = TOP_KEYS.iter().find_map(|key| textures.get(*key))?.clone();
    for _ in 0..MAX_CHAIN {
        match texture.strip_prefix('#') {
            Some(variable) => texture = textures.get(variable)?.clone(),
            None => return Some(texture),
        }
    }
    None
}

/// `namespace:path` as its two parts; without a namespace it is the game's.
fn reference_of(reference: &str) -> (&str, &str) {
    reference
        .split_once(':')
        .unwrap_or(("minecraft", reference))
}

/// The mean colour of a texture's opaque pixels and the share of its pixels that are opaque.
/// An animated texture is a column of frames: only the first counts.
fn average(png: &[u8]) -> Option<(Rgb, f32)> {
    let image = image::load_from_memory_with_format(png, image::ImageFormat::Png)
        .ok()?
        .to_rgba8();
    let (width, height) = image.dimensions();
    let height = height.min(width);
    if width == 0 || height == 0 {
        return None;
    }
    let (mut sum, mut opaque) = ([0u64; 3], 0u64);
    for y in 0..height {
        for x in 0..width {
            let pixel = image.get_pixel(x, y);
            if pixel[3] >= 128 {
                for (total, channel) in sum.iter_mut().zip(pixel.0) {
                    *total += u64::from(channel);
                }
                opaque += 1;
            }
        }
    }
    let cover = opaque as f32 / (u64::from(width) * u64::from(height)) as f32;
    if opaque == 0 {
        return Some(([0; 3], 0.0));
    }
    Some((
        sum.map(|total| ((total + opaque / 2) / opaque) as u8),
        cover,
    ))
}

#[cfg(test)]
pub(super) mod tests {
    use std::io::Write;

    use super::*;

    /// A texture of `side` by `side` pixels, `opaque` of them `rgb` and the rest clear.
    pub(in super::super) fn png(rgb: Rgb, side: u32, opaque: u32) -> Vec<u8> {
        let mut image = image::RgbaImage::new(side, side);
        for (i, pixel) in image.pixels_mut().enumerate() {
            if (i as u32) < opaque {
                *pixel = image::Rgba([rgb[0], rgb[1], rgb[2], 255]);
            }
        }
        let mut bytes = Vec::new();
        image
            .write_to(
                &mut std::io::Cursor::new(&mut bytes),
                image::ImageFormat::Png,
            )
            .unwrap();
        bytes
    }

    pub(in super::super) fn jar(mods: &Path, name: &str, files: &[(&str, Vec<u8>)]) {
        let mut zip = zip::ZipWriter::new(File::create(mods.join(name)).unwrap());
        for (path, bytes) in files {
            zip.start_file(*path, zip::write::SimpleFileOptions::default())
                .unwrap();
            zip.write_all(bytes).unwrap();
        }
        zip.finish().unwrap();
    }

    pub(in super::super) fn text(json: &str) -> Vec<u8> {
        json.as_bytes().to_vec()
    }

    fn looks_of(mods: &Path) -> Arc<ModLooks> {
        ModLooksCache::default().get(mods, &mods_stamp(mods))
    }

    #[test]
    fn a_mod_block_shows_its_top_texture() {
        let mods = tempfile::tempdir().unwrap();
        jar(
            mods.path(),
            "autumn.jar",
            &[
                (
                    "assets/autumn/blockstates/red_maple_leaves.json",
                    text(r#"{"variants":{"":{"model":"autumn:block/red_maple_leaves"}}}"#),
                ),
                (
                    "assets/autumn/models/block/red_maple_leaves.json",
                    text(
                        r#"{"parent":"minecraft:block/cube_all","textures":{"all":"autumn:block/red_maple_leaves"}}"#,
                    ),
                ),
                (
                    "assets/autumn/textures/block/red_maple_leaves.png",
                    png([200, 40, 20], 16, 200),
                ),
                (
                    "assets/autumn/blockstates/maple_log.json",
                    text(
                        r#"{"variants":{"axis=x":{"model":"autumn:block/maple_log_horizontal"},"axis=y":{"model":"autumn:block/maple_log"}}}"#,
                    ),
                ),
                (
                    "assets/autumn/models/block/maple_log.json",
                    text(
                        r#"{"parent":"minecraft:block/cube_column","textures":{"end":"autumn:block/maple_log_top","side":"autumn:block/maple_log"}}"#,
                    ),
                ),
                (
                    "assets/autumn/textures/block/maple_log_top.png",
                    png([150, 120, 70], 16, 256),
                ),
            ],
        );
        let looks = looks_of(mods.path());
        let session = looks.session();
        assert_eq!(
            session.look("autumn:red_maple_leaves"),
            Look::Color([200, 40, 20])
        );
        assert_eq!(
            session.look("autumn:maple_log"),
            Look::Color([150, 120, 70])
        );
    }

    #[test]
    fn a_tinted_texture_takes_the_green_of_its_kind() {
        let mods = tempfile::tempdir().unwrap();
        let tinted_cube = r##"{"elements":[{"from":[0,0,0],"to":[16,16,16],"faces":{"up":{"texture":"#top","tintindex":0}}}]}"##;
        jar(
            mods.path(),
            "lush.jar",
            &[
                (
                    "assets/lush/blockstates/peat_grass.json",
                    text(r#"{"variants":{"":[{"model":"lush:block/peat_grass"}]}}"#),
                ),
                (
                    "assets/lush/models/block/peat_grass.json",
                    text(
                        r#"{"parent":"lush:block/tinted_cube","textures":{"top":"lush:block/peat_grass_top"}}"#,
                    ),
                ),
                (
                    "assets/lush/models/block/tinted_cube.json",
                    text(tinted_cube),
                ),
                (
                    "assets/lush/textures/block/peat_grass_top.png",
                    png([255, 255, 255], 16, 256),
                ),
                (
                    "assets/lush/blockstates/fir_leaves.json",
                    text(r#"{"variants":{"":{"model":"lush:block/fir_leaves"}}}"#),
                ),
                (
                    "assets/lush/models/block/fir_leaves.json",
                    text(
                        r#"{"parent":"minecraft:block/leaves","textures":{"all":"lush:block/fir_leaves"}}"#,
                    ),
                ),
                (
                    "assets/lush/textures/block/fir_leaves.png",
                    png([255, 255, 255], 16, 256),
                ),
            ],
        );
        let looks = looks_of(mods.path());
        let session = looks.session();
        assert_eq!(session.look("lush:peat_grass"), Look::Color(GRASS));
        assert_eq!(session.look("lush:fir_leaves"), Look::Color(FOLIAGE));
    }

    #[test]
    fn plants_and_sparse_textures_are_seen_through() {
        let mods = tempfile::tempdir().unwrap();
        jar(
            mods.path(),
            "plants.jar",
            &[
                (
                    "assets/plants/blockstates/glowcap.json",
                    text(r#"{"variants":{"":{"model":"plants:block/glowcap"}}}"#),
                ),
                (
                    "assets/plants/models/block/glowcap.json",
                    text(
                        r#"{"parent":"minecraft:block/cross","textures":{"cross":"plants:block/glowcap"}}"#,
                    ),
                ),
                (
                    "assets/plants/blockstates/thistle.json",
                    text(r#"{"multipart":[{"apply":{"model":"plants:block/thistle"}}]}"#),
                ),
                (
                    "assets/plants/models/block/thistle.json",
                    text(r#"{"textures":{"particle":"plants:block/thistle"}}"#),
                ),
                (
                    "assets/plants/textures/block/thistle.png",
                    png([120, 60, 160], 16, 40),
                ),
            ],
        );
        let looks = looks_of(mods.path());
        let session = looks.session();
        assert_eq!(session.look("plants:glowcap"), Look::SeeThrough);
        assert_eq!(session.look("plants:thistle"), Look::SeeThrough);
    }

    #[test]
    fn a_vanilla_texture_looks_like_its_block_in_the_table() {
        let mods = tempfile::tempdir().unwrap();
        jar(
            mods.path(),
            "reuse.jar",
            &[
                (
                    "assets/reuse/blockstates/polished_thing.json",
                    text(r#"{"variants":{"":{"model":"reuse:block/polished_thing"}}}"#),
                ),
                (
                    "assets/reuse/models/block/polished_thing.json",
                    text(
                        r#"{"parent":"minecraft:block/cube_all","textures":{"all":"minecraft:block/deepslate"}}"#,
                    ),
                ),
            ],
        );
        let looks = looks_of(mods.path());
        assert_eq!(
            looks.session().look("reuse:polished_thing"),
            vanilla_look("minecraft:deepslate").unwrap()
        );
    }

    #[test]
    fn a_block_the_jars_do_not_explain_is_guessed_from_its_name() {
        let mods = tempfile::tempdir().unwrap();
        jar(
            mods.path(),
            "odd.jar",
            &[(
                "assets/odd/blockstates/bark_log.json",
                text(r#"{"variants":{"":{"model":"odd:block/missing"}}}"#),
            )],
        );
        std::fs::write(mods.path().join("broken.jar"), b"not a zip").unwrap();
        let looks = looks_of(mods.path());
        let session = looks.session();
        assert_eq!(
            session.look("odd:bark_log"),
            vanilla_look("minecraft:oak_log").unwrap()
        );
        assert_eq!(
            session.look("nomod:fir_leaves"),
            vanilla_look("minecraft:oak_leaves").unwrap()
        );
    }

    #[test]
    fn the_stamp_changes_with_the_enabled_jars_only() {
        let mods = tempfile::tempdir().unwrap();
        let before = mods_stamp(mods.path());
        assert_eq!(before, mods_stamp(&mods.path().join("missing")));
        jar(mods.path(), "a.jar", &[]);
        let with = mods_stamp(mods.path());
        assert_ne!(before, with);
        std::fs::write(mods.path().join("b.jar.disabled"), b"").unwrap();
        assert_eq!(with, mods_stamp(mods.path()));
    }

    #[test]
    fn the_cache_reads_the_jars_again_once_they_change() {
        let mods = tempfile::tempdir().unwrap();
        let cache = ModLooksCache::default();
        let first = cache.get(mods.path(), &mods_stamp(mods.path()));
        assert!(Arc::ptr_eq(
            &first,
            &cache.get(mods.path(), &mods_stamp(mods.path()))
        ));
        jar(mods.path(), "a.jar", &[]);
        assert!(!Arc::ptr_eq(
            &first,
            &cache.get(mods.path(), &mods_stamp(mods.path()))
        ));
    }
}
