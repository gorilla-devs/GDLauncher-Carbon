use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock, TryLockError};

use tracing_appender::non_blocking::{NonBlocking, WorkerGuard};
use tracing_subscriber::{
    EnvFilter, prelude::__tracing_subscriber_SubscriberExt, util::SubscriberInitExt,
};

/// Hard cap for a single log file (launcher session logs and per-instance game logs).
/// Without it a log-spamming game can grow one session file past 100 GB; once the cap
/// is reached, further output is dropped after a single truncation notice.
pub const MAX_LOG_FILE_SIZE: u64 = 256 * 1024 * 1024;

pub const LOG_TRUNCATION_NOTICE: &[u8] = b"\n[log truncated: file size cap reached]\n";

/// `Write` wrapper that drops output past [`MAX_LOG_FILE_SIZE`].
#[cfg_attr(debug_assertions, allow(dead_code))]
struct SizeCappedWriter<W: std::io::Write> {
    inner: W,
    written: u64,
    truncated: bool,
}

impl<W: std::io::Write> SizeCappedWriter<W> {
    /// `already_written` is what the file holds already: after a panic the
    /// same file is reopened for appending, and the cap bounds the file, not
    /// one writer.
    #[cfg_attr(debug_assertions, allow(dead_code))]
    fn new(inner: W, already_written: u64) -> Self {
        Self {
            inner,
            written: already_written,
            truncated: already_written >= MAX_LOG_FILE_SIZE,
        }
    }
}

impl<W: std::io::Write> std::io::Write for SizeCappedWriter<W> {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        if self.truncated {
            // Report the bytes as written so tracing doesn't treat this as an error.
            return Ok(buf.len());
        }

        if self.written + buf.len() as u64 > MAX_LOG_FILE_SIZE {
            self.truncated = true;
            let _ = self.inner.write_all(LOG_TRUNCATION_NOTICE);
            let _ = self.inner.flush();
            return Ok(buf.len());
        }

        let n = self.inner.write(buf)?;
        self.written += n as u64;
        Ok(n)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        self.inner.flush()
    }
}

fn generate_logs_filters() -> String {
    #[cfg(debug_assertions)]
    let app_level = "carbon_app=trace";
    #[cfg(not(debug_assertions))]
    let app_level = "carbon_app=debug";

    let filters = &[
        "debug",
        app_level,
        "hyper::client::pool=warn",
        "reqwest::connect=warn",
        "hyper::proto::h1::conn=warn",
        "hyper::proto::h1::io=warn",
        "hyper::proto::h1::decode=warn",
        "hyper_util::client::legacy::pool=warn",
        "hyper_util::client::legacy::connect::http=warn",
        "hyper_util::client::legacy::connect::dns=warn",
        "hyper_util::client::legacy::client=warn",
        "reqwest::async_impl::client=warn",
        "hyper::client::connect::http=warn",
        "hyper::client::connect::dns=warn",
        "rustls::client::hs=warn",
        "rustls::client::tls13=warn",
        "h2::client=warn",
        "rustls::client::common=warn",
        "h2::codec::framed_read=warn",
        "h2::codec::framed_write=warn",
        "h2::proto::settings=warn",
        "tungstenite::protocol=warn",
    ];

    filters.to_vec().join(",")
}

/// Cleanup old log files, keeping only the most recent `keep_count` files.
/// Reused by the cache-cleanup dialog so the launcher's "don't blanket-
/// wipe logs" policy is enforced from a single place.
pub fn cleanup_old_logs(logs_path: &Path, keep_count: usize) {
    for error in cleanup_old_logs_report(logs_path, keep_count) {
        eprintln!("{error}");
    }
}
/// Like [`cleanup_old_logs`], but returns the errors, for the cache cleanup dialog.
pub fn cleanup_old_logs_report(logs_path: &Path, keep_count: usize) -> Vec<String> {
    let mut errors = Vec::new();
    let entries = match std::fs::read_dir(logs_path) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return errors,
        Err(error) => return vec![format!("{}: {error}", logs_path.display())],
    };
    let mut logs = Vec::new();
    for entry in entries {
        let entry = match entry {
            Ok(entry) => entry,
            Err(error) => {
                errors.push(format!("{}: {error}", logs_path.display()));
                continue;
            }
        };
        let path = entry.path();
        if path.extension().is_some_and(|e| e == "log") {
            match entry.metadata().and_then(|m| m.modified()) {
                Ok(time) => logs.push((time, path)),
                Err(error) => errors.push(format!("{}: {error}", path.display())),
            }
        }
    }
    // Without every modification time the newest logs can't be told apart,
    // so none are removed.
    if !errors.is_empty() {
        return errors;
    }
    logs.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    for (_, path) in logs.into_iter().skip(keep_count) {
        if let Err(error) = std::fs::remove_file(&path) {
            if error.kind() != std::io::ErrorKind::NotFound {
                errors.push(format!("{}: {error}", path.display()));
            }
        }
    }
    errors
}

#[cfg(test)]
mod log_cleanup_tests {
    use super::*;

    fn logs(root: &Path) {
        for index in 0..13 {
            let file = std::fs::File::create(root.join(format!("{index}.log"))).unwrap();
            file.set_times(
                std::fs::FileTimes::new()
                    .set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_secs(index)),
            )
            .unwrap();
        }
        std::fs::write(root.join("keep.txt"), b"unrelated").unwrap();
    }

    #[test]
    fn log_cleanup_keeps_newest_ten_and_unrelated_files() {
        let root = tempfile::tempdir().unwrap();
        logs(root.path());
        assert!(cleanup_old_logs_report(root.path(), 10).is_empty());
        for index in 0..13 {
            assert_eq!(
                root.path().join(format!("{index}.log")).exists(),
                index >= 3
            );
        }
        assert_eq!(
            std::fs::read(root.path().join("keep.txt")).unwrap(),
            b"unrelated"
        );
        assert!(cleanup_old_logs_report(&root.path().join("missing"), 10).is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn log_cleanup_reports_effective_denials_without_retiring_recent_logs() {
        use std::os::unix::fs::PermissionsExt;
        let root = tempfile::tempdir().unwrap();
        logs(root.path());
        std::fs::set_permissions(root.path(), std::fs::Permissions::from_mode(0o555)).unwrap();
        let probe = std::fs::remove_file(root.path().join("0.log"));
        let errors = cleanup_old_logs_report(root.path(), 10);
        std::fs::set_permissions(root.path(), std::fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(
            probe.unwrap_err().kind(),
            std::io::ErrorKind::PermissionDenied
        );
        assert_eq!(errors.len(), 3);
        for index in 0..13 {
            assert!(root.path().join(format!("{index}.log")).exists());
        }
        assert!(errors.iter().all(|error| error.contains(".log")));
    }
}

/// The release build's file writer and its `WorkerGuard`, always set and
/// taken together. Dropping the guard blocks until pending lines are on disk,
/// and `std::process::exit` runs no destructors, so the guard lives here where
/// [`flush_and_exit`] can take it. `None` in debug builds, and briefly while
/// [`rearm_file_logger_after_panic`] rebuilds the writer (events then go to a
/// no-op sink).
static LOG_STATE: Mutex<Option<(NonBlocking, WorkerGuard)>> = Mutex::new(None);

/// The file layer's `MakeWriter`, reading the current writer from
/// [`LOG_STATE`] on every event. Not a `reload::Layer`, which holds a lock
/// while formatting, so a panicking `Display` would deadlock the panic hook.
struct SlotWriter;

impl<'a> tracing_subscriber::fmt::MakeWriter<'a> for SlotWriter {
    type Writer = SlotOrSink;

    fn make_writer(&'a self) -> Self::Writer {
        // Only clones an `Option<NonBlocking>`, but a logging call (even one
        // from a panic hook mid-rebuild) must never wait for a lock.
        match LOG_STATE.try_lock() {
            Ok(state) => match &*state {
                Some((writer, _)) => SlotOrSink::Slot(writer.clone()),
                None => SlotOrSink::Sink(std::io::sink()),
            },
            Err(_) => SlotOrSink::Sink(std::io::sink()),
        }
    }
}

/// The file writer, or a no-op sink when [`LOG_STATE`] is empty or its lock
/// is busy. The sink drops that one event's output; it never blocks or retries.
enum SlotOrSink {
    Slot(NonBlocking),
    Sink(std::io::Sink),
}

impl std::io::Write for SlotOrSink {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        match self {
            SlotOrSink::Slot(writer) => writer.write(buf),
            SlotOrSink::Sink(sink) => sink.write(buf),
        }
    }

    fn flush(&mut self) -> std::io::Result<()> {
        match self {
            SlotOrSink::Slot(writer) => writer.flush(),
            SlotOrSink::Sink(sink) => sink.flush(),
        }
    }
}

/// The file the release build logs to, set once by `setup_logger`. Rolling
/// appenders open in append mode, so a rebuild after a panic continues the
/// same file.
static LOG_FILE_LOCATION: OnceLock<(PathBuf, String)> = OnceLock::new();

/// Builds the file writer and its `WorkerGuard` for `(logs_path, file_name)`.
/// Uses the appender builder, not `rolling::never`, which panics on a
/// filesystem error: inside the panic hook that would abort the process. The
/// size cap starts from the file's size on disk (the builder has opened it by
/// then), so it bounds the file across rebuilds.
fn build_file_writer(
    logs_path: &Path,
    file_name: &str,
) -> Result<(NonBlocking, WorkerGuard), tracing_appender::rolling::InitError> {
    let file_appender = tracing_appender::rolling::Builder::new()
        .rotation(tracing_appender::rolling::Rotation::NEVER)
        .filename_prefix(file_name.to_string())
        .build(logs_path)?;

    let already_written = std::fs::metadata(logs_path.join(file_name))
        .map(|metadata| metadata.len())
        .unwrap_or(0);

    Ok(tracing_appender::non_blocking(SizeCappedWriter::new(
        file_appender,
        already_written,
    )))
}

/// Flushes the release build's file log and exits. A bare
/// `std::process::exit` skips the `WorkerGuard`'s drop, and under CPU load the
/// line naming why the process exits can be lost. Exit through here after
/// logging a fatal error.
pub fn flush_and_exit(code: i32) -> ! {
    // Nothing panics while holding this lock, but a poisoned one still gives
    // its value instead of a second panic.
    let state = LOG_STATE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .take();
    // Dropping the tuple drops its `WorkerGuard` half, which sends the
    // worker thread a shutdown message and blocks (bounded, see
    // `tracing_appender::non_blocking::WorkerGuard`) until it confirms the
    // channel is drained. The `NonBlocking` half's drop is inert.
    drop(state);
    std::process::exit(code);
}

/// Installs a panic hook that flushes the release build's file log and
/// re-arms it ([`rearm_file_logger_after_panic`]), then runs the previous hook.
/// Unwinding never drops a `'static`, so without it the last lines before a
/// panic may never reach disk.
pub fn install_panic_hook() {
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        rearm_file_logger_after_panic();
        previous(info);
    }));
}

/// Flushes the file log by dropping the writer and guard, then stores a new
/// pair, so file logging survives any number of panics. Uses `try_lock` only:
/// a panic hook must never block, so a busy lock skips the flush.
fn rearm_file_logger_after_panic() {
    // Flush: dropping the `WorkerGuard` blocks until the worker has written
    // everything. `had_writer` is false in debug builds and before
    // `setup_logger`, where a panic must print nothing here.
    let had_writer = match LOG_STATE.try_lock() {
        Ok(mut state) => {
            let taken = state.take();
            let had_writer = taken.is_some();
            drop(taken);
            had_writer
        }
        Err(TryLockError::Poisoned(poisoned)) => {
            let taken = poisoned.into_inner().take();
            let had_writer = taken.is_some();
            drop(taken);
            had_writer
        }
        Err(TryLockError::WouldBlock) => {
            eprintln!(
                "carbon_app: panic hook could not acquire the log state lock (held by a \
                 concurrent or reentrant panic) — skipping log flush/re-arm for this panic"
            );
            return;
        }
    };

    let Some((logs_path, file_name)) = LOG_FILE_LOCATION.get() else {
        if had_writer {
            // A writer without a recorded file location: `setup_logger` sets
            // both together, so this should not happen.
            eprintln!(
                "carbon_app: panic hook flushed the log file but has no recorded log file \
                 location to re-arm; logging is now dead for the rest of this process"
            );
        }
        // Nothing was ever set up, so there is nothing to flush or re-arm.
        return;
    };

    // Rebuild, with no lock held.
    let new_pair = match build_file_writer(logs_path, file_name) {
        Ok(pair) => pair,
        // The flush already happened, so this panic's line is on disk.
        // Returning instead of panicking keeps the hook from aborting the
        // process; later lines are dropped.
        Err(e) => {
            eprintln!(
                "carbon_app: panic hook flushed the log file but failed to recreate the file \
                 appender ({e}); logging is now dead for the rest of this process"
            );
            return;
        }
    };

    // Store the new pair as one unit.
    match LOG_STATE.try_lock() {
        Ok(mut state) => *state = Some(new_pair),
        Err(TryLockError::Poisoned(poisoned)) => *poisoned.into_inner() = Some(new_pair),
        Err(TryLockError::WouldBlock) => {
            eprintln!(
                "carbon_app: panic hook rebuilt the file logger but could not store it (lock \
                 held by a concurrent or reentrant panic); logging stays dead until a later \
                 panic's hook re-arms it"
            );
            // `new_pair` drops here, before any event has seen it.
        }
    }
}

/// Installs the tracing subscriber. In release builds the file writer's
/// `WorkerGuard` is kept in [`LOG_STATE`], so [`flush_and_exit`] and
/// [`install_panic_hook`] can reach it from anywhere.
pub async fn setup_logger(runtime_path: &Path) {
    let logs_path = runtime_path.join("__gdl_logs__");

    println!("Logs path: {}", logs_path.display());

    if !logs_path.exists() {
        tokio::fs::create_dir_all(&logs_path).await.unwrap();
    }

    // Keep only the last 10 log files. Same retention as the cache-cleanup
    // dialog enforces — recent logs are useful for debugging crashes that
    // happened a few launches ago, so we don't blanket-wipe them.
    cleanup_old_logs(&logs_path, 10);

    let filter = EnvFilter::builder();

    // We need to check if the env is present, because, although
    // `EnvFilter::from_env()` says in it's docs that it will return an error
    // if the env is not set, reading the source of the method reveals this is
    // not true :(
    let filter = if std::env::var("RUST_LOG").is_ok() {
        println!("loaded logger directives from `RUST_LOG` env");

        filter.from_env().expect("logger directives are invalid")
    } else {
        let directives = generate_logs_filters();

        println!(
            "loaded default logger directives, to override, set `RUST_LOG` env var\n\
             RUST_LOG=\"{directives}\""
        );

        filter.parse(directives).unwrap()
    };

    // let processor = tracing_forest::Printer::new()
    //     .formatter(tracing_forest::printer::Pretty)
    //     // .formatter(serde_json::to_string_pretty)
    //     .writer(non_blocking);
    // let layer = tracing_forest::ForestLayer::from(processor);

    #[cfg(debug_assertions)]
    {
        let printer = tracing_subscriber::fmt::layer()
            .with_target(true)
            .with_ansi(true)
            .pretty()
            .with_thread_names(true);

        tracing_subscriber::registry()
            .with(printer)
            .with(filter)
            .init();
    }
    #[cfg(not(debug_assertions))]
    {
        let file_name = format!("{}.log", chrono::Local::now().format("%Y-%m-%d_%H-%M-%S"));

        let (writer, guard) = build_file_writer(&logs_path, &file_name)
            .expect("failed to initialize the release build's file logger");

        let printer = tracing_subscriber::fmt::layer()
            .with_target(true)
            .with_ansi(true)
            .pretty()
            .with_thread_names(false)
            .with_writer(SlotWriter);

        tracing_subscriber::registry()
            .with(printer)
            .with(filter)
            .init();

        // Fill `LOG_STATE` before the first log call below: until then
        // `SlotWriter` sends every line to the no-op sink.
        *LOG_STATE
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some((writer, guard));
        let _ = LOG_FILE_LOCATION.set((logs_path.clone(), file_name));

        tracing::trace!("Logger initialized");
    }
}

#[cfg(test)]
mod test {
    use std::io::Write;

    #[test]
    fn size_capped_writer_stops_at_cap() {
        let mut writer = super::SizeCappedWriter {
            inner: Vec::new(),
            written: super::MAX_LOG_FILE_SIZE - 10,
            truncated: false,
        };

        writer.write_all(b"0123456789").unwrap();
        assert_eq!(writer.inner, b"0123456789");

        // This write crosses the cap: dropped, notice appended, no error reported
        writer.write_all(b"overflow").unwrap();
        assert!(writer.truncated);
        let expected = [b"0123456789" as &[u8], super::LOG_TRUNCATION_NOTICE].concat();
        assert_eq!(writer.inner, expected);

        // Subsequent writes are silently dropped
        writer.write_all(b"more").unwrap();
        assert_eq!(writer.inner, expected);
    }

    #[test]
    fn size_capped_writer_new_seeds_from_already_written() {
        // A reopened file already holds content: the cap counts those bytes too.
        let mut writer = super::SizeCappedWriter::new(Vec::new(), super::MAX_LOG_FILE_SIZE - 5);

        writer.write_all(b"1234").unwrap();
        assert!(!writer.truncated, "5 bytes under the cap should still fit");

        writer.write_all(b"overflow").unwrap();
        assert!(
            writer.truncated,
            "the pre-existing bytes plus new writes should cross the cap"
        );
    }

    #[test]
    fn size_capped_writer_new_already_at_cap_starts_truncated() {
        // A file reopened at or past the cap (e.g. a previous generation
        // already appended the truncation notice) must stay truncated
        // immediately, not accept another `MAX_LOG_FILE_SIZE` worth of bytes.
        let writer = super::SizeCappedWriter::new(Vec::new(), super::MAX_LOG_FILE_SIZE);
        assert!(writer.truncated);
    }

    const PANIC_HOOK_PROBE_MARKER: &str = "PANIC_HOOK_PROBE_MARKER_9d3fa1c4";

    /// The `panic_hook_probe` binary next to this test binary.
    /// `CARGO_BIN_EXE_<name>` is set only for integration tests, so a unit
    /// test in a `bin` target falls back to the directory of `current_exe()`.
    fn panic_hook_probe_path() -> std::path::PathBuf {
        if let Ok(path) = std::env::var("CARGO_BIN_EXE_panic_hook_probe") {
            return std::path::PathBuf::from(path);
        }
        let exe = std::env::current_exe().expect("failed to resolve the test binary's own path");
        let profile_dir = exe
            .parent() // .../target/<profile>/deps
            .and_then(|p| p.parent()) // .../target/<profile>
            .expect("test binary path has no target/<profile> ancestor");
        let name = if cfg!(windows) {
            "panic_hook_probe.exe"
        } else {
            "panic_hook_probe"
        };
        profile_dir.join(name)
    }

    /// A line logged right before a panic reaches disk. Release builds only,
    /// as debug builds log to stdout (`cargo test --release` runs it). It runs
    /// `panic_hook_probe`: a panic inside a test runs on a libtest worker
    /// thread, where the line reaches disk with or without the hook.
    #[cfg(not(debug_assertions))]
    #[test]
    fn panic_hook_flushes_pending_log_line_before_unwind() {
        let probe = panic_hook_probe_path();
        assert!(
            probe.exists(),
            "panic_hook_probe binary not found at {probe:?} — \
             `cargo build`/`cargo test` should have produced it alongside carbon_app"
        );

        let tmp = tempfile::tempdir().unwrap();
        let status = std::process::Command::new(&probe)
            .arg(tmp.path())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .expect("failed to spawn panic_hook_probe");
        assert!(
            !status.success(),
            "panic_hook_probe should have exited non-zero: it panics deliberately"
        );

        let logs_dir = tmp.path().join("__gdl_logs__");
        let newest = std::fs::read_dir(&logs_dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .max_by_key(|e| e.metadata().unwrap().modified().unwrap())
            .expect("setup_logger should have created a log file");
        let contents = std::fs::read_to_string(newest.path()).unwrap();
        assert!(
            contents.contains(PANIC_HOOK_PROBE_MARKER),
            "expected the panic hook to have flushed the pending log line to \
             disk before panic_hook_probe exited; log contents:\n{contents}"
        );
    }

    const POST_PANIC_MARKER: &str = "PANIC_HOOK_PROBE_POST_PANIC_MARKER_7f0eaa2c";

    /// File logging still works after a panic the process survives. Without
    /// the re-arm, the first survived panic would drop every later line,
    /// including a later fatal panic's. Release builds only, like the test
    /// above.
    #[cfg(not(debug_assertions))]
    #[test]
    fn panic_hook_rearms_file_logger_after_a_survived_panic() {
        let probe = panic_hook_probe_path();
        assert!(
            probe.exists(),
            "panic_hook_probe binary not found at {probe:?} — \
             `cargo build`/`cargo test` should have produced it alongside carbon_app"
        );

        let tmp = tempfile::tempdir().unwrap();
        let status = std::process::Command::new(&probe)
            .arg(tmp.path())
            .arg("survivable")
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .expect("failed to spawn panic_hook_probe");
        assert!(
            status.success(),
            "panic_hook_probe in survivable mode should have exited 0: it catches its \
             own deliberate panic and continues"
        );

        let logs_dir = tmp.path().join("__gdl_logs__");
        let newest = std::fs::read_dir(&logs_dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .max_by_key(|e| e.metadata().unwrap().modified().unwrap())
            .expect("setup_logger should have created a log file");
        let contents = std::fs::read_to_string(newest.path()).unwrap();

        assert!(
            contents.contains(PANIC_HOOK_PROBE_MARKER),
            "expected the pre-panic line to have reached disk; log contents:\n{contents}"
        );
        assert!(
            contents.contains(POST_PANIC_MARKER),
            "expected the panic hook to have re-armed file logging after the survived \
             panic, so the line logged afterward would still reach disk; log \
             contents:\n{contents}"
        );
    }

    /// A panic while an event is formatted does not hang the panic hook (see
    /// `SlotWriter` for the deadlock a `reload::Layer` has). The probe runs
    /// with a bounded timeout, so a hang fails this test instead of hanging
    /// the suite.
    #[cfg(not(debug_assertions))]
    #[test]
    fn panic_hook_survives_a_panic_during_event_formatting() {
        let probe = panic_hook_probe_path();
        assert!(
            probe.exists(),
            "panic_hook_probe binary not found at {probe:?} — \
             `cargo build`/`cargo test` should have produced it alongside carbon_app"
        );

        let tmp = tempfile::tempdir().unwrap();
        let mut child = std::process::Command::new(&probe)
            .arg(tmp.path())
            .arg("format_panic")
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .expect("failed to spawn panic_hook_probe");

        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(15);
        let status = loop {
            if let Some(status) = child.try_wait().expect("failed to poll panic_hook_probe") {
                break status;
            }
            if std::time::Instant::now() >= deadline {
                let _ = child.kill();
                let _ = child.wait();
                panic!(
                    "panic_hook_probe in format_panic mode did not exit within 15s — this is \
                     the self-deadlock this test exists to catch, not a slow machine"
                );
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        };
        assert!(
            status.success(),
            "panic_hook_probe in format_panic mode should have exited 0: it catches its \
             own deliberate panic and continues"
        );

        let logs_dir = tmp.path().join("__gdl_logs__");
        let newest = std::fs::read_dir(&logs_dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .max_by_key(|e| e.metadata().unwrap().modified().unwrap())
            .expect("setup_logger should have created a log file");
        let contents = std::fs::read_to_string(newest.path()).unwrap();

        assert!(
            contents.contains(PANIC_HOOK_PROBE_MARKER),
            "expected the pre-panic line to have reached disk; log contents:\n{contents}"
        );
        assert!(
            contents.contains(POST_PANIC_MARKER),
            "expected the panic hook to have re-armed file logging after the format-time \
             panic, so the line logged afterward would still reach disk; log \
             contents:\n{contents}"
        );
    }
}
