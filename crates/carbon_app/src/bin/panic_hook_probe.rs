//! Panics on a real main thread for the panic hook tests in `../logger.rs`
//! (inside a `#[test]` the log writer flushes anyway). The second argument
//! picks the panic: `fatal` (default, exits non-zero), `survivable` (caught
//! with `catch_unwind`, logs one more line, exits 0) or `format_panic` (a
//! panic while formatting a logged event, then caught).
#[path = "../logger.rs"]
#[allow(dead_code)]
mod logger;

/// The wrapper tests read this after the process exits, to see whether the
/// line reached disk.
const MARKER: &str = "PANIC_HOOK_PROBE_MARKER_9d3fa1c4";

/// Logged after the panic in `survivable` mode. Reaches disk only if
/// `install_panic_hook` re-armed file logging after the survived panic.
const POST_PANIC_MARKER: &str = "PANIC_HOOK_PROBE_POST_PANIC_MARKER_7f0eaa2c";

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let log_dir = args
        .get(1)
        .expect("usage: panic_hook_probe <log_dir> [fatal|survivable]");
    let mode = args.get(2).map(String::as_str).unwrap_or("fatal");

    tokio::runtime::Runtime::new()
        .expect("failed to build a tokio runtime")
        .block_on(logger::setup_logger(std::path::Path::new(log_dir)));

    logger::install_panic_hook();

    match mode {
        "fatal" => {
            tracing::error!("{}", MARKER);
            panic!("panic_hook_probe: deliberate panic on the real main thread");
        }
        "survivable" => {
            tracing::error!("{}", MARKER);

            // The panic hook fires at the `panic!` call, before unwinding;
            // `catch_unwind` only keeps the unwind from reaching `main`.
            let result = std::panic::catch_unwind(|| {
                panic!("panic_hook_probe: deliberate survivable panic on the real main thread");
            });
            assert!(
                result.is_err(),
                "the deliberate panic should have been caught"
            );

            tracing::info!("{}", POST_PANIC_MARKER);

            // Flush and exit explicitly: `LOG_STATE` is a static, never dropped
            // when `main` returns, so the line above could still sit in the
            // writer's channel when the test reads the file.
            logger::flush_and_exit(0);
        }
        "format_panic" => {
            tracing::error!("{}", MARKER);

            struct PanicsOnDisplay;
            impl std::fmt::Display for PanicsOnDisplay {
                fn fmt(&self, _f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                    panic!(
                        "panic_hook_probe: deliberate panic from inside a logged field's \
                         Display impl, invoked while tracing_subscriber's fmt layer is \
                         formatting the event"
                    );
                }
            }

            // `tracing::error!` dispatches synchronously down to
            // `format_event`, which calls `PanicsOnDisplay::fmt` for `%bad`, so
            // the panic happens inside this call, before `make_writer`.
            let result = std::panic::catch_unwind(|| {
                tracing::error!(bad = %PanicsOnDisplay, "this field's Display panics while formatting");
            });
            assert!(
                result.is_err(),
                "the deliberate Display-impl panic should have been caught"
            );

            tracing::info!("{}", POST_PANIC_MARKER);
            logger::flush_and_exit(0);
        }
        other => panic!("panic_hook_probe: unknown mode {other:?}"),
    }
}
