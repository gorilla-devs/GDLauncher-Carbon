use serde::{Deserialize, Deserializer};

/// Deserialize an `Option<Option<T>>` field where an absent key means "leave
/// unchanged" and an explicit `null` means "clear it". Plain derive cannot tell
/// those apart. Paired with `#[serde(default)]`, this only runs when the key is
/// present, so `null` becomes `Some(None)` and a value `Some(Some(value))`.
///
/// Use as `#[serde(default, deserialize_with =
/// "crate::util::deserialize_double_option")]`.
pub fn deserialize_double_option<'de, D, T>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    Deserialize::deserialize(deserializer).map(Some)
}
