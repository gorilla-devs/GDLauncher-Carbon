//! `compat_probe`: what `tests/cross_version.rs` runs from an older checkout
//! against a newer database, so these subcommands must stay stable:
//! `open <db_path>` runs [`carbon_repos::compat::MigrationSet::open`] and
//! `check <db_path>` runs the query checker; both exit non-zero on a refusal
//! or violation and print a `PROBE:<RESULT>` line.

use carbon_repos::checker::{
    check_classification, check_insert_datetime_columns, check_manifests, check_module,
    check_nullability, check_pool_routing, check_query_plans,
};
use carbon_repos::compat::{OpenVerdict, RefusalKind};
use carbon_repos::registry::QueryCheck;
use rusqlite::Connection;
use std::path::Path;
use std::process::ExitCode;

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let (cmd, db_path) = match (args.first(), args.get(1)) {
        (Some(cmd), Some(path)) => (cmd.as_str(), Path::new(path.as_str())),
        _ => {
            eprintln!("usage: compat_probe <open|check> <db_path>");
            return ExitCode::FAILURE;
        }
    };
    match cmd {
        "open" => probe_open(db_path),
        "check" => probe_check(db_path),
        other => {
            eprintln!("unknown subcommand `{other}` (expected `open` or `check`)");
            ExitCode::FAILURE
        }
    }
}

/// Runs the bidirectional runner against `db_path` and reports the verdict.
fn probe_open(db_path: &Path) -> ExitCode {
    let mut conn = match Connection::open(db_path) {
        Ok(c) => c,
        Err(e) => {
            println!("PROBE:OPEN_ERROR|{e}");
            return ExitCode::FAILURE;
        }
    };
    let (set, _count) = carbon_repos::get_migrations();
    match set.open(&mut conn, db_path) {
        Ok(OpenVerdict::Proceed) => {
            println!("PROBE:PROCEED");
            ExitCode::SUCCESS
        }
        Ok(OpenVerdict::Downgraded) => {
            println!("PROBE:DOWNGRADED");
            ExitCode::SUCCESS
        }
        Ok(OpenVerdict::Refuse(kind)) => {
            match kind {
                RefusalKind::BackwardsMigration => println!("PROBE:REFUSE|BACKWARDS_MIGRATION"),
                RefusalKind::Diverged { version } => println!("PROBE:REFUSE|DIVERGED|{version}"),
                RefusalKind::DowngradeFailed => println!("PROBE:REFUSE|DOWNGRADE_FAILED"),
            }
            ExitCode::FAILURE
        }
        Err(e) => {
            println!("PROBE:OPEN_ERROR|{e}");
            ExitCode::FAILURE
        }
    }
}

/// Runs the full query checker against the live on-disk schema at `db_path`.
fn probe_check(db_path: &Path) -> ExitCode {
    let mut conn = match Connection::open(db_path) {
        Ok(c) => c,
        Err(e) => {
            println!("PROBE:OPEN_ERROR|{e}");
            return ExitCode::FAILURE;
        }
    };
    let queries = all_registered_queries();
    let mut violations = Vec::new();
    // Every checker rule shaped `(conn, queries) -> Vec<String>` runs here;
    // `tests/module_registration.rs` checks the list is complete.
    // `check_handwritten_sql` lints source files, not queries against a
    // schema, so it is left out.
    violations.extend(check_module(&conn, &queries));
    violations.extend(check_manifests(&mut conn, &queries));
    violations.extend(check_nullability(&conn, &queries));
    violations.extend(check_query_plans(&conn, &queries));
    violations.extend(check_classification(&mut conn, &queries));
    violations.extend(check_insert_datetime_columns(&conn, &queries));
    // Needs no schema, so the completeness test does not track it, but a
    // shape and pool mismatch is worth catching here too.
    violations.extend(check_pool_routing(&queries));

    if violations.is_empty() {
        println!("PROBE:CHECK_OK|{}", queries.len());
        ExitCode::SUCCESS
    } else {
        for v in &violations {
            eprintln!("  {v}");
        }
        println!("PROBE:CHECK_VIOLATIONS|{}", violations.len());
        ExitCode::FAILURE
    }
}

/// Every registered `QueryCheck`, from the same aggregator the in-process
/// checker tests use.
fn all_registered_queries() -> Vec<QueryCheck> {
    carbon_repos::repos::all_queries()
}
