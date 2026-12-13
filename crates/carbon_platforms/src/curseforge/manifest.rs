use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Manifest {
    pub minecraft: Minecraft,
    pub manifest_type: String,
    pub manifest_version: i32,
    pub name: String,
    pub version: Option<String>,
    pub author: String,
    pub overrides: String,
    pub files: Vec<ManifestFileReference>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Minecraft {
    pub version: String,
    pub mod_loaders: Vec<ModLoaders>,
    /// The heap the pack's author recommends, in MB.
    #[serde(
        default,
        deserialize_with = "lenient_ram",
        skip_serializing_if = "Option::is_none"
    )]
    pub recommended_ram: Option<u32>,
}

/// A value that is not a whole number of MB reads as none: it is only a
/// hint, never a reason to refuse the pack.
fn lenient_ram<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<Option<u32>, D::Error> {
    let value = serde_json::Value::deserialize(deserializer)?;
    Ok(match value {
        serde_json::Value::Number(number) => number.as_u64().and_then(|n| u32::try_from(n).ok()),
        serde_json::Value::String(text) => text.trim().parse().ok(),
        _ => None,
    })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModLoaders {
    pub id: String,
    pub primary: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ManifestFileReference {
    #[serde(rename = "projectID")]
    pub project_id: i32,
    #[serde(rename = "fileID")]
    pub file_id: i32,
    pub required: bool,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_manifest_reads_the_recommended_ram_when_it_has_one() {
        let manifest = |minecraft: &str| {
            serde_json::from_str::<Manifest>(&format!(
                r#"{{"minecraft":{minecraft},"manifestType":"minecraftModpack","manifestVersion":1,
                "name":"p","author":"a","overrides":"overrides","files":[]}}"#
            ))
            .unwrap()
        };

        let with = manifest(r#"{"version":"1.21.1","modLoaders":[],"recommendedRam":10240}"#);
        assert_eq!(with.minecraft.recommended_ram, Some(10240));
        let without = manifest(r#"{"version":"1.21.1","modLoaders":[]}"#);
        assert_eq!(without.minecraft.recommended_ram, None);
        let quoted = manifest(r#"{"version":"1.21.1","modLoaders":[],"recommendedRam":"6144"}"#);
        assert_eq!(quoted.minecraft.recommended_ram, Some(6144));
        for odd in ["null", "-1", "8.5", "\"lots\"", "{}"] {
            let odd = manifest(&format!(
                r#"{{"version":"1.21.1","modLoaders":[],"recommendedRam":{odd}}}"#
            ));
            assert_eq!(odd.minecraft.recommended_ram, None);
        }
    }
}
