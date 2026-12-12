//! Applies all migrations to a fresh DB, dumps the schema through
//! [`carbon_repos::schema_dump`] and compares it byte for byte with
//! `baseline/baseline.sql`.
//!
//! The fresh-install runner (`src/compat.rs`) also replays that file as DDL;
//! `tests/baseline.rs` covers that use.

use carbon_repos::schema_dump::dump_schema;
use rusqlite::Connection;

const SNAPSHOT: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/baseline/baseline.sql");

/// Writes the current dump to `baseline/baseline.sql`. Run with
/// `cargo test -p carbon_repos --test schema_snapshot -- --ignored generate_snapshot`.
#[test]
#[ignore]
fn generate_snapshot() {
    let dir = tempfile::tempdir().unwrap();
    let mut conn = Connection::open(dir.path().join("gen.db")).unwrap();
    let (migrations, _count) = carbon_repos::get_migrations();
    migrations.to_latest(&mut conn).unwrap();
    std::fs::write(SNAPSHOT, dump_schema(&conn).unwrap()).unwrap();
}

#[test]
fn migrated_schema_matches_committed_snapshot() {
    let dir = tempfile::tempdir().unwrap();
    let mut conn = Connection::open(dir.path().join("snapshot.db")).unwrap();
    let (migrations, _count) = carbon_repos::get_migrations();
    migrations.to_latest(&mut conn).unwrap();

    let dump = dump_schema(&conn).unwrap();
    let committed =
        std::fs::read_to_string(SNAPSHOT).expect("committed baseline/baseline.sql must exist");
    assert_eq!(
        dump, committed,
        "normalized schema dump no longer matches the committed baseline"
    );
}
