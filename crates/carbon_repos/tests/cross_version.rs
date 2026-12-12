//! Cross-version tests: an older checkout's `compat_probe` must check its
//! queries against, and open, a database this checkout created. With
//! `GDL_OLD_CHECKOUT` unset they print these steps and pass:
//!
//! ```sh
//! git worktree add /tmp/gdl-prev <previous-stable-tag>
//! GDL_OLD_CHECKOUT=/tmp/gdl-prev cargo test -p carbon_repos --test cross_version
//! ```

use rusqlite::Connection;
use std::path::{Path, PathBuf};
use std::process::Command;

/// The old checkout to test against, or `None` when unset (the tests skip).
fn old_checkout() -> Option<PathBuf> {
    match std::env::var("GDL_OLD_CHECKOUT") {
        Ok(p) if !p.trim().is_empty() => Some(PathBuf::from(p)),
        _ => None,
    }
}

/// Prints the activation steps and returns `None` when the harness is not
/// active, so the caller can return early.
fn skip_if_inactive(test: &str) -> Option<PathBuf> {
    match old_checkout() {
        Some(root) => Some(root),
        None => {
            println!(
                "[{test}] skipped: GDL_OLD_CHECKOUT is unset.\n\
                 This cross-version test needs a previous stable release checkout to run against,\n\
                 which does not exist until this floor release ships. Until then the simulation\n\
                 equivalents in tests/compat_runner.rs provide the coverage. To activate after a\n\
                 post-floor tag exists:\n\
                   git worktree add /tmp/gdl-prev <previous-stable-tag>\n\
                   GDL_OLD_CHECKOUT=/tmp/gdl-prev cargo test -p carbon_repos --test cross_version"
            );
            None
        }
    }
}

/// The `Cargo.toml` of the old checkout's `carbon_repos` crate. Accepts either a
/// repo-root checkout (`<root>/crates/carbon_repos/Cargo.toml`) or a path that
/// already points at the crate directory (`<root>/Cargo.toml`).
fn old_manifest(root: &Path) -> PathBuf {
    let nested = root.join("crates/carbon_repos/Cargo.toml");
    if nested.exists() {
        nested
    } else {
        root.join("Cargo.toml")
    }
}

/// Runs the old checkout's `compat_probe <subcmd> <db>` and returns
/// `(exit-success, combined output)`. Panics if the process cannot start: a
/// set `GDL_OLD_CHECKOUT` means the test was asked for.
fn run_old_probe(root: &Path, subcmd: &str, db: &Path) -> (bool, String) {
    let manifest = old_manifest(root);
    assert!(
        manifest.exists(),
        "GDL_OLD_CHECKOUT={} has no carbon_repos Cargo.toml at {}",
        root.display(),
        manifest.display()
    );
    let output = Command::new("cargo")
        .args([
            "run",
            "--quiet",
            "--manifest-path",
            &manifest.to_string_lossy(),
            "--bin",
            "compat_probe",
            "--",
            subcmd,
        ])
        .arg(db)
        .output()
        .unwrap_or_else(|e| {
            panic!(
                "could not launch the old checkout's compat_probe (cargo run at {}): {e}",
                manifest.display()
            )
        });
    let stdout = String::from_utf8_lossy(&output.stdout).to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).to_string();
    let combined = format!("{stdout}{stderr}");
    // A build failure means the old checkout has no compat_probe bin, so
    // cross-version testing is not possible with it.
    assert!(
        !combined.contains("no bin target named `compat_probe`")
            && !combined.contains("error: no bin target"),
        "the old checkout at {} has no `compat_probe` bin — it predates the compatibility \
         floor, so cross-version testing cannot run against it yet:\n{combined}",
        root.display()
    );
    (output.status.success(), combined)
}

/// Builds a fully migrated database at `path` with this checkout's
/// migration list, for the old binary to open.
fn head_migrated_db(path: &Path) {
    let mut conn = Connection::open(path).unwrap();
    let (set, _count) = carbon_repos::get_migrations();
    set.to_latest(&mut conn).unwrap();
}

#[test]
fn cross_version_overlay_old_checker_accepts_head_schema() {
    // The previous release's checker against this release's schema.
    let Some(root) = skip_if_inactive("cross_version_overlay_old_checker_accepts_head_schema")
    else {
        return;
    };

    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("gdl_conf.db");
    head_migrated_db(&db);

    let (ok, out) = run_old_probe(&root, "check", &db);
    assert!(
        ok && out.contains("PROBE:CHECK_OK"),
        "the old release's checker must accept this release's schema (clean overlay); \
         probe output:\n{out}"
    );
}

#[test]
fn cross_version_down_run_by_old_runner() {
    // The previous release's runner opening a database this release created.
    let Some(root) = skip_if_inactive("cross_version_down_run_by_old_runner") else {
        return;
    };

    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("gdl_conf.db");
    head_migrated_db(&db);

    // The old runner must open the newer database: PROCEED when every extra
    // migration is additive, DOWNGRADED after a checked down-run. Both exit
    // zero; a refusal or a crash fails the test.
    let (ok, out) = run_old_probe(&root, "open", &db);
    assert!(
        ok && (out.contains("PROBE:PROCEED") || out.contains("PROBE:DOWNGRADED")),
        "the old release's runner must open this release's database (overlay or verified \
         down-run), not refuse or crash; probe output:\n{out}"
    );
}
