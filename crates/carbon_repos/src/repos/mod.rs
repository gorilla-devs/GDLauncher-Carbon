pub mod account;
pub mod active_downloads;
pub mod app_configuration;
pub mod frontend_preference;
pub mod http_cache;
pub mod instance;
pub mod java;
pub mod mod_file_cache;
pub mod mod_metadata;
pub mod modpack_cache;
pub mod server;
pub mod skin;
pub mod version_meta;
pub mod world_datapack_cache;

/// Every registered `QueryCheck` across the repo modules above, used by the
/// checker tests and by `compat_probe`. `tests/module_registration.rs` checks
/// that this extends every module declared here.
pub fn all_queries() -> Vec<crate::registry::QueryCheck> {
    let mut all: Vec<crate::registry::QueryCheck> = Vec::new();
    all.extend(account::all_queries());
    all.extend(active_downloads::all_queries());
    all.extend(app_configuration::all_queries());
    all.extend(frontend_preference::all_queries());
    all.extend(http_cache::all_queries());
    all.extend(instance::all_queries());
    all.extend(java::all_queries());
    all.extend(mod_file_cache::all_queries());
    all.extend(mod_metadata::all_queries());
    all.extend(modpack_cache::all_queries());
    all.extend(server::all_queries());
    all.extend(skin::all_queries());
    all.extend(version_meta::all_queries());
    all.extend(world_datapack_cache::all_queries());
    all
}
