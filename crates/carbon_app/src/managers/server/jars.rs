use crate::managers::vtask::Subtask;
use anyhow::{Context, Result};
use carbon_net::{Checksum, DownloadOptions, Downloadable};
use carbon_rt_path::ServerPath;
use reqwest_middleware::ClientWithMiddleware;
use std::path::Path;
use tracing::info;

/// Build the `Downloadable` for a server jar from the manifest's
/// `downloads.server` object, with its checksum and size so the downloader can
/// skip a valid file and verify a new one.
fn server_jar_downloadable(
    server_download: &serde_json::Value,
    jar_path: &Path,
) -> Result<Downloadable> {
    let download_url = server_download["url"]
        .as_str()
        .context("No server download URL found for this version")?;
    let expected_size = server_download["size"].as_u64();
    let expected_sha1 = server_download["sha1"].as_str();

    let mut downloadable = Downloadable::new(download_url, jar_path)
        .with_checksum(expected_sha1.map(|s| Checksum::Sha1(s.to_string())));
    if let Some(size) = expected_size {
        downloadable = downloadable.with_size(size);
    }

    Ok(downloadable)
}

/// Download a vanilla Minecraft server jar for the given version.
///
/// Finds the URL, size and SHA1 in the Mojang version manifest and downloads
/// through carbon_net's shared downloader (retries, timeouts, checksum).
/// Reports progress to `progress` when given.
pub async fn download_vanilla_server_jar(
    client: &ClientWithMiddleware,
    game_version: &str,
    server_path: &ServerPath,
    progress: Option<&Subtask>,
    cancel: &tokio_util::sync::CancellationToken,
) -> Result<()> {
    anyhow::ensure!(!cancel.is_cancelled(), "Server jar download cancelled");
    let jar_path = server_path.get_server_jar_path();

    // Ensure data directory exists
    let data_path = server_path.get_data_path();
    tokio::fs::create_dir_all(&data_path)
        .await
        .context("Failed to create server data directory")?;

    // Fetch version manifest
    let manifest_url = "https://piston-meta.mojang.com/mc/game/version_manifest_v2.json";
    let manifest: serde_json::Value =
        crate::managers::runtime_lifecycle::wait_or_cancel(cancel, async {
            client
                .get(manifest_url)
                .send()
                .await
                .context("Failed to fetch version manifest")?
                .json()
                .await
                .context("Failed to parse version manifest")
        })
        .await??;

    // Find the version entry
    let versions = manifest["versions"]
        .as_array()
        .context("Invalid manifest format")?;

    let version_entry = versions
        .iter()
        .find(|v| v["id"].as_str() == Some(game_version))
        .context(format!("Version {} not found in manifest", game_version))?;

    let version_url = version_entry["url"]
        .as_str()
        .context("Version entry missing URL")?;

    // Fetch version details
    let version_details: serde_json::Value =
        crate::managers::runtime_lifecycle::wait_or_cancel(cancel, async {
            client
                .get(version_url)
                .send()
                .await
                .context("Failed to fetch version details")?
                .json()
                .await
                .context("Failed to parse version details")
        })
        .await??;

    let server_download = &version_details["downloads"]["server"];
    let downloadable = server_jar_downloadable(server_download, &jar_path)?;
    let expected_size = downloadable.size;

    info!(
        "Downloading server jar for {} from {} (expected {:?} bytes, sha1 {:?})",
        game_version,
        downloadable.url,
        expected_size,
        server_download["sha1"].as_str()
    );

    if let Some(p) = progress {
        match expected_size {
            Some(size) => p.update_download(0, size, false),
            None => p.start_opaque(),
        }
    }

    // Bridge carbon_net's byte-count progress into the subtask. `tokio::join!`
    // runs it next to the download without needing `progress` to be `'static`.
    let (progress_tx, mut progress_rx) = tokio::sync::watch::channel(carbon_net::Progress::new());

    let forward_progress = async {
        while progress_rx.changed().await.is_ok() {
            if let Some(p) = progress {
                let snapshot = progress_rx.borrow();
                p.update_download_progress(&snapshot, false);
            }
            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        }
    };

    let downloadables = [downloadable];
    let download = carbon_net::download_multiple(
        &downloadables,
        operation_download_options(cancel, progress_tx),
    );

    let (result, ()) = tokio::join!(download, forward_progress);
    result.context("Failed to download server jar")?;

    if let Some(p) = progress {
        match expected_size {
            Some(_) => p.complete_download(),
            None => p.complete_opaque(),
        }
    }

    info!("Server jar downloaded and verified successfully");

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn server_jar_progress_keeps_native_bytes() {
        let task =
            crate::managers::vtask::VisualTask::new(crate::api::translation::Translation::Test);
        let p = task.subtask(crate::api::translation::Translation::Test);
        let mut snapshot = carbon_net::Progress::new();
        snapshot.current_size = 4_294_967_296;
        snapshot.total_size = 5_368_709_120;
        p.update_download_progress(&snapshot, false);
        assert_eq!(
            task.downloaded_bytes().await,
            (4_294_967_296, 5_368_709_120)
        );
        assert!((task.progress_float().await - 0.8).abs() < 0.00001);
    }

    #[test]
    fn server_jar_downloadable_carries_checksum_and_size_from_manifest() {
        let server_download = serde_json::json!({
            "sha1": "da39a3ee5e6b4b0d3255bfef95601890afd80709",
            "size": 12345,
            "url": "https://example.com/server.jar",
        });

        let downloadable =
            server_jar_downloadable(&server_download, Path::new("/tmp/server.jar")).unwrap();

        assert_eq!(downloadable.url, "https://example.com/server.jar");
        assert_eq!(downloadable.size, Some(12345));
        match downloadable.checksum {
            Some(Checksum::Sha1(hash)) => {
                assert_eq!(hash, "da39a3ee5e6b4b0d3255bfef95601890afd80709")
            }
            other => panic!("expected a Sha1 checksum, got {other:?}"),
        }
    }

    #[test]
    fn server_jar_downloadable_tolerates_a_manifest_missing_sha1_or_size() {
        // A missing field skips that check instead of failing the download.
        let server_download = serde_json::json!({
            "url": "https://example.com/server.jar",
        });

        let downloadable =
            server_jar_downloadable(&server_download, Path::new("/tmp/server.jar")).unwrap();

        assert_eq!(downloadable.size, None);
        assert!(downloadable.checksum.is_none());
    }

    #[test]
    fn server_jar_downloadable_errors_without_a_url() {
        let server_download = serde_json::json!({ "size": 123 });

        assert!(server_jar_downloadable(&server_download, Path::new("/tmp/server.jar")).is_err());
    }
}

fn operation_download_options(
    cancel: &tokio_util::sync::CancellationToken,
    progress: tokio::sync::watch::Sender<carbon_net::Progress>,
) -> carbon_net::DownloadOptions {
    DownloadOptions::builder()
        .concurrency(1)
        .progress_sender(progress)
        .cancel_token(cancel.clone())
        .build()
}

#[cfg(test)]
mod download_tests {
    use super::*;
    #[tokio::test]
    async fn operation_token_reaches_download_supervisor() {
        let cancel = tokio_util::sync::CancellationToken::new();
        cancel.cancel();
        let (tx, _rx) = tokio::sync::watch::channel(carbon_net::Progress::new());
        // Empty batch: run_downloads has no file worker or request to execute.
        let result =
            carbon_net::download_multiple(&[], operation_download_options(&cancel, tx)).await;
        assert!(
            matches!(result, Err(carbon_net::DownloadError::Cancelled)),
            "operation cancellation was lost: {result:?}"
        );
        let (tx, _rx) = tokio::sync::watch::channel(carbon_net::Progress::new());
        assert_eq!(
            carbon_net::download_multiple(
                &[],
                operation_download_options(&tokio_util::sync::CancellationToken::new(), tx)
            )
            .await
            .unwrap(),
            false
        );
    }
}
