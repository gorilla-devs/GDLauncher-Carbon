//! Bidirectional runner tests.
//!
//! The runner takes the migration list as a parameter, so an "old binary" is
//! the real 25-migration list and a "new binary" that list plus synthetic
//! migrations. Overlay, checked down-runs and every refusal run in-process. The
//! planted failures (corrupt down, tampered checksum, missing metadata, a down
//! that succeeds into the wrong schema) must be refused.

use carbon_repos::compat::{MigrationDef, MigrationKind, MigrationSet, OpenVerdict, RefusalKind};
use carbon_repos::schema_dump::dump_schema;
use rusqlite::Connection;
use std::path::{Path, PathBuf};

/// The 25 historical migrations: the "old binary". Later migrations are left
/// out so the version arithmetic below stays fixed.
fn base() -> MigrationSet {
    let mut set = carbon_repos::get_migrations().0;
    assert!(set.migrations.len() >= 25);
    assert_eq!(set.migrations[0].name, "20240120134904_init");
    assert_eq!(
        set.migrations[24].name,
        "20260410000000_add_server_modpack_info"
    );
    set.migrations.truncate(25);
    assert_eq!(set.migrations.len(), 25, "historical old-binary boundary");
    set
}

/// Clones a set and appends synthetic migrations, the "new binary".
fn extend(base: &MigrationSet, extra: &[MigrationDef]) -> MigrationSet {
    let mut migrations = base.migrations.clone();
    migrations.extend_from_slice(extra);
    MigrationSet { migrations }
}

/// Additive migration 26: a brand-new table an older binary can ignore. Its
/// down drops the table (used when a later breaking migration forces the whole
/// range to be stepped back).
const ADD_WIDGET: MigrationDef = MigrationDef {
    name: "26_add_widget",
    up_sql: "CREATE TABLE Widget (id INTEGER PRIMARY KEY, label TEXT);",
    down_sql: Some("DROP TABLE Widget;"),
    kind: MigrationKind::Additive,
    data_down: "full",
};

/// Breaking migration 27: rebuilds `Widget` without the `label` column. Its
/// down restores `Widget` from the prior DDL, as a generated down does, so the
/// result matches replaying the ups to version 26.
const DROP_WIDGET_LABEL: MigrationDef = MigrationDef {
    name: "27_drop_widget_label",
    up_sql: "CREATE TABLE Widget_new (id INTEGER PRIMARY KEY);\
             INSERT INTO Widget_new (id) SELECT id FROM Widget;\
             DROP TABLE Widget;\
             ALTER TABLE Widget_new RENAME TO Widget;",
    down_sql: Some(
        "DROP TABLE Widget;\
         CREATE TABLE Widget (id INTEGER PRIMARY KEY, label TEXT);",
    ),
    kind: MigrationKind::Breaking,
    data_down: "full",
};

fn open_db(path: &Path) -> Connection {
    Connection::open(path).unwrap()
}

fn user_version(conn: &Connection) -> i32 {
    conn.pragma_query_value(None, "user_version", |r| r.get(0))
        .unwrap()
}

fn table_exists(conn: &Connection, name: &str) -> bool {
    conn.query_row(
        "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name=?1",
        [name],
        |r| r.get::<_, i64>(0),
    )
    .unwrap()
        > 0
}

/// A temp file DB with a stable path, so down-run snapshotting has a file to copy.
fn temp_db() -> (tempfile::TempDir, PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("gdl_conf.db");
    (dir, path)
}

#[test]
fn fresh_install_backfills_all_metadata_rows() {
    let (_d, path) = temp_db();
    let mut conn = open_db(&path);
    let set = base();
    set.to_latest(&mut conn).unwrap();

    assert_eq!(user_version(&conn), 25);
    let rows: i64 = conn
        .query_row("SELECT COUNT(*) FROM _migrations", [], |r| r.get(0))
        .unwrap();
    assert_eq!(rows, 25, "every applied migration is recorded");

    // Row 1 has the real name, the sha256 of its up, and the breaking kind
    // with no stored down.
    let (name, checksum, kind, down): (String, String, String, Option<String>) = conn
        .query_row(
            "SELECT name, checksum, kind, down_sql FROM _migrations WHERE version = 1",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .unwrap();
    assert_eq!(name, "20240120134904_init");
    assert_eq!(checksum, set.checksum(1));
    assert_eq!(kind, "breaking");
    assert_eq!(down, None);
}

#[test]
fn upgrader_without_metadata_is_backfilled_then_reopen_is_noop() {
    // An older upgraded database: schema at 25, no `_migrations` table. The
    // runner backfills without re-applying, and a second open does nothing.
    let (_d, path) = temp_db();
    let mut conn = open_db(&path);
    let set = base();

    // The older on-disk state: apply the ups and set the version, with no
    // metadata.
    for def in &set.migrations {
        conn.execute_batch(def.up_sql).unwrap();
    }
    conn.pragma_update(None, "user_version", 25).unwrap();

    assert!(matches!(
        set.open(&mut conn, &path).unwrap(),
        OpenVerdict::Proceed
    ));
    let rows: i64 = conn
        .query_row("SELECT COUNT(*) FROM _migrations", [], |r| r.get(0))
        .unwrap();
    assert_eq!(rows, 25, "backfill records every already-applied migration");
    assert_eq!(user_version(&conn), 25);

    // Second open: rows present, checksums match, nothing pending.
    assert!(matches!(
        set.open(&mut conn, &path).unwrap(),
        OpenVerdict::Proceed
    ));
}

#[test]
fn additive_ahead_overlays_and_leaves_schema_untouched() {
    let (_d, path) = temp_db();
    let l26 = extend(&base(), &[ADD_WIDGET]);
    let l25 = base();

    // New binary writes to version 26.
    {
        let mut conn = open_db(&path);
        l26.to_latest(&mut conn).unwrap();
        assert_eq!(user_version(&conn), 26);
        assert!(table_exists(&conn, "Widget"));
    }

    // Old binary opens it: overlay, touching nothing.
    {
        let mut conn = open_db(&path);
        let verdict = l25.open(&mut conn, &path).unwrap();
        assert_eq!(verdict, OpenVerdict::Proceed);
        assert_eq!(
            user_version(&conn),
            26,
            "overlay leaves the newer version in place"
        );
        assert!(table_exists(&conn, "Widget"), "overlay touches nothing");
    }

    // New binary re-opens: no-op.
    {
        let mut conn = open_db(&path);
        assert_eq!(l26.open(&mut conn, &path).unwrap(), OpenVerdict::Proceed);
        assert_eq!(user_version(&conn), 26);
    }
}

#[test]
fn breaking_ahead_down_runs_and_restores_byte_identical_schema() {
    let (_d, path) = temp_db();
    let l25 = base();
    let l27 = extend(&base(), &[ADD_WIDGET, DROP_WIDGET_LABEL]);

    // Reference: the old binary's own schema at 25.
    let reference = {
        let mut c = open_db(&path.with_extension("ref.db"));
        l25.to_latest(&mut c).unwrap();
        dump_schema(&c).unwrap()
    };

    // New binary writes to version 27 (additive 26 + breaking 27).
    {
        let mut conn = open_db(&path);
        l27.to_latest(&mut conn).unwrap();
        assert_eq!(user_version(&conn), 27);
    }

    // Old binary opens it: any breaking migration ahead forces a checked
    // down-run over the whole range back to 25.
    {
        let mut conn = open_db(&path);
        let verdict = l25.open(&mut conn, &path).unwrap();
        assert_eq!(verdict, OpenVerdict::Downgraded);
        assert_eq!(user_version(&conn), 25);
        assert!(
            !table_exists(&conn, "Widget"),
            "additive 26 was also stepped back"
        );
        assert_eq!(
            dump_schema(&conn).unwrap(),
            reference,
            "schema is byte-identical to own 25"
        );

        let ahead: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM _migrations WHERE version > 25",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(
            ahead, 0,
            "stepped-back migrations' metadata rows are removed"
        );
    }

    // The pre-downgrade snapshot is preserved.
    let snapshot = path.with_file_name("gdl_conf.pre-downgrade.db");
    assert!(snapshot.exists(), "pre-downgrade snapshot must be kept");

    // Re-upgrading from the downgraded state re-applies both migrations.
    {
        let mut conn = open_db(&path);
        assert_eq!(l27.open(&mut conn, &path).unwrap(), OpenVerdict::Proceed);
        assert_eq!(user_version(&conn), 27);
    }
}

#[test]
fn a_rolled_back_down_run_offers_no_snapshot() {
    // The down-run is atomic, so every failure leaves the database as it was,
    // and the snapshot taken before it is removed. A refused build is offered
    // a backup from before the update, never a copy of what it refused.
    let (_d, path) = temp_db();
    let bad_down = MigrationDef {
        name: "27_bad_down",
        up_sql: "CREATE TABLE Gizmo (id INTEGER PRIMARY KEY);",
        down_sql: Some("THIS IS NOT VALID SQL;"),
        kind: MigrationKind::Breaking,
        data_down: "full",
    };
    let l26 = extend(&base(), &[bad_down]);
    let l25 = base();

    {
        let mut conn = open_db(&path);
        l26.to_latest(&mut conn).unwrap();
    }

    let mut conn = open_db(&path);
    assert_eq!(
        l25.open(&mut conn, &path).unwrap(),
        OpenVerdict::Refuse(RefusalKind::DowngradeFailed)
    );
    assert_no_snapshot(&path);
}

/// No pre-downgrade snapshot is left beside the database at `path`.
fn assert_no_snapshot(path: &Path) {
    let snapshot = path.with_file_name("gdl_conf.pre-downgrade.db");
    assert!(
        !snapshot.exists(),
        "a refused down-run must not leave its snapshot behind"
    );
}

#[test]
fn corrupt_down_rolls_back_and_leaves_the_database_intact() {
    // CENSUS-SELFTEST: compat.downgrade-corrupt-down
    let (_d, path) = temp_db();
    let bad_down = MigrationDef {
        name: "27_bad_down",
        up_sql: "CREATE TABLE Gizmo (id INTEGER PRIMARY KEY);",
        down_sql: Some("THIS IS NOT VALID SQL;"),
        kind: MigrationKind::Breaking,
        data_down: "full",
    };
    let l26 = extend(&base(), &[bad_down]);
    let l25 = base();

    {
        let mut conn = open_db(&path);
        l26.to_latest(&mut conn).unwrap();
        assert_eq!(user_version(&conn), 26);
    }

    {
        let mut conn = open_db(&path);
        assert_eq!(
            l25.open(&mut conn, &path).unwrap(),
            OpenVerdict::Refuse(RefusalKind::DowngradeFailed)
        );
        assert_no_snapshot(&path);
        // The database is untouched: still at 26 with the metadata and table.
        assert_eq!(user_version(&conn), 26);
        assert!(table_exists(&conn, "Gizmo"));
        let ahead: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM _migrations WHERE version = 26",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(
            ahead, 1,
            "the ahead metadata row must remain after rollback"
        );
    }
}

#[test]
fn a_down_that_succeeds_into_the_wrong_schema_is_caught() {
    // CENSUS-SELFTEST: compat.downgrade-schema-mismatch
    // The down runs cleanly but does not restore the binary's schema; the
    // check rejects it and rolls back.
    let (_d, path) = temp_db();
    let wrong_down = MigrationDef {
        name: "27_wrong_down",
        up_sql: "CREATE TABLE Gadget (id INTEGER PRIMARY KEY, extra TEXT);",
        // Valid SQL, but it leaves a spurious table and never drops Gadget, so
        // the resulting schema differs from the reference at 25.
        down_sql: Some("CREATE TABLE Bogus (x INTEGER);"),
        kind: MigrationKind::Breaking,
        data_down: "full",
    };
    let l26 = extend(&base(), &[wrong_down]);
    let l25 = base();

    {
        let mut conn = open_db(&path);
        l26.to_latest(&mut conn).unwrap();
    }

    {
        let mut conn = open_db(&path);
        assert_eq!(
            l25.open(&mut conn, &path).unwrap(),
            OpenVerdict::Refuse(RefusalKind::DowngradeFailed),
            "a mismatched post-down schema must be refused"
        );
        assert_no_snapshot(&path);
        // Rolled back: original schema intact, Bogus never committed.
        assert_eq!(user_version(&conn), 26);
        assert!(table_exists(&conn, "Gadget"));
        assert!(
            !table_exists(&conn, "Bogus"),
            "the failed down must not persist"
        );
    }
}

#[test]
fn tampered_checksum_is_refused_as_diverged() {
    // CENSUS-SELFTEST: compat.diverged-checksum
    let (_d, path) = temp_db();
    let set = base();
    {
        let mut conn = open_db(&path);
        set.to_latest(&mut conn).unwrap();
        conn.execute(
            "UPDATE _migrations SET checksum = 'deadbeef' WHERE version = 5",
            [],
        )
        .unwrap();
    }

    let mut conn = open_db(&path);
    match set.open(&mut conn, &path).unwrap() {
        OpenVerdict::Refuse(RefusalKind::Diverged { version }) => assert_eq!(version, 5),
        other => panic!("expected Diverged at version 5, got {other:?}"),
    }
}

#[test]
fn missing_metadata_above_own_count_is_backwards_migration() {
    // CENSUS-SELFTEST: compat.backwards-missing-metadata
    // A version ahead with no metadata row cannot be stepped back through.
    let (_d, path) = temp_db();
    let l25 = base();
    {
        let mut conn = open_db(&path);
        l25.to_latest(&mut conn).unwrap();
        // Apply a synthetic 26 up and bump the version, but record no row.
        conn.execute_batch("CREATE TABLE Orphan (id INTEGER PRIMARY KEY);")
            .unwrap();
        conn.pragma_update(None, "user_version", 26).unwrap();
    }

    let mut conn = open_db(&path);
    assert_eq!(
        l25.open(&mut conn, &path).unwrap(),
        OpenVerdict::Refuse(RefusalKind::BackwardsMigration)
    );
}

#[test]
fn breaking_ahead_without_a_stored_down_is_refused_and_leaves_no_snapshot() {
    // CENSUS-SELFTEST: compat.downgrade-breaking-no-down
    // A breaking migration ahead with no stored down cannot be reversed: the
    // open refuses, leaves the database intact and removes its snapshot.
    let (_d, path) = temp_db();
    let breaking_no_down = MigrationDef {
        name: "27_breaking_no_down",
        up_sql: "CREATE TABLE Sprocket (id INTEGER PRIMARY KEY, note TEXT);\
                 CREATE UNIQUE INDEX idx_sprocket_note ON Sprocket (note);",
        // A breaking migration with no down, like the historical ones: the
        // runner cannot step back through it.
        down_sql: None,
        kind: MigrationKind::Breaking,
        data_down: "full",
    };
    let l26 = extend(&base(), &[breaking_no_down]);
    let l25 = base();

    {
        let mut conn = open_db(&path);
        l26.to_latest(&mut conn).unwrap();
        assert_eq!(user_version(&conn), 26);
    }

    {
        let mut conn = open_db(&path);
        assert_eq!(
            l25.open(&mut conn, &path).unwrap(),
            OpenVerdict::Refuse(RefusalKind::DowngradeFailed),
            "a down-less breaking migration must be refused"
        );
        assert_no_snapshot(&path);
        // Untouched: still at 26 with the table and its metadata row.
        assert_eq!(user_version(&conn), 26);
        assert!(table_exists(&conn, "Sprocket"));
        let ahead: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM _migrations WHERE version = 26",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(ahead, 1, "the ahead metadata row must remain after refusal");
    }
}

#[test]
fn breaking_only_range_down_runs_from_intermediate_version() {
    // Opening with L26 against an L27 database steps back only migration 27,
    // restoring the schema to 26 (Widget with its label).
    let (_d, path) = temp_db();
    let l26 = extend(&base(), &[ADD_WIDGET]);
    let l27 = extend(&base(), &[ADD_WIDGET, DROP_WIDGET_LABEL]);

    let reference_26 = {
        let mut c = open_db(&path.with_extension("ref.db"));
        l26.to_latest(&mut c).unwrap();
        dump_schema(&c).unwrap()
    };

    {
        let mut conn = open_db(&path);
        l27.to_latest(&mut conn).unwrap();
    }

    let mut conn = open_db(&path);
    assert_eq!(l26.open(&mut conn, &path).unwrap(), OpenVerdict::Downgraded);
    assert_eq!(user_version(&conn), 26);
    assert_eq!(dump_schema(&conn).unwrap(), reference_26);
}

#[test]
fn stale_migrations_row_above_user_version_self_heals_on_reapply() {
    // A file-level restore out of sync with its `-wal` (Time Machine, VSS)
    // rolls `user_version` back to N-1 but keeps the schema and the
    // `_migrations` row for N. Re-applying must not fail on that row's
    // primary key.
    const IDEMPOTENT_WIDGET: MigrationDef = MigrationDef {
        name: "26_idempotent_widget",
        up_sql: "CREATE TABLE IF NOT EXISTS Widget (id INTEGER PRIMARY KEY);",
        down_sql: Some("DROP TABLE Widget;"),
        kind: MigrationKind::Additive,
        data_down: "full",
    };
    let (_d, path) = temp_db();
    let l26 = extend(&base(), &[IDEMPOTENT_WIDGET]);

    let mut conn = open_db(&path);
    l26.to_latest(&mut conn).unwrap();
    assert_eq!(user_version(&conn), 26);
    assert!(table_exists(&conn, "Widget"));

    // The restore: only the version counter goes back; the schema and the
    // stale `_migrations` row for 26 stay.
    conn.pragma_update(None, "user_version", 25).unwrap();

    // Re-running applies 26's up again as a no-op (`IF NOT EXISTS`) and
    // replaces its metadata row.
    l26.to_latest(&mut conn).unwrap();
    assert_eq!(user_version(&conn), 26);

    let rows: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM _migrations WHERE version = 26",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(rows, 1, "the stale row must be replaced, not duplicated");
}

/// Breaking migration 26, self-contained so a down-run covers one version.
/// The breaking kind is what forces the down-run.
const BREAKING_AT_26: MigrationDef = MigrationDef {
    name: "26_add_gadget",
    up_sql: "CREATE TABLE Gadget (id INTEGER PRIMARY KEY);",
    down_sql: Some("DROP TABLE Gadget;"),
    kind: MigrationKind::Breaking,
    data_down: "full",
};

/// A torn file-level restore can leave `_migrations` rows for versions the
/// schema never received. Such a row is not down-run.
///
/// The planted down rewrites data without changing the schema (the
/// `--dml-reviewed` kind), so it would succeed and pass the schema check.
#[test]
fn stale_migration_rows_above_user_version_are_not_down_run() {
    let (_d, path) = temp_db();
    let l25 = base();
    let l26 = extend(&base(), &[BREAKING_AT_26]);

    let reference = {
        let mut c = open_db(&path.with_extension("ref.db"));
        l25.to_latest(&mut c).unwrap();
        dump_schema(&c).unwrap()
    };

    {
        let mut conn = open_db(&path);
        l26.to_latest(&mut conn).unwrap();
        assert_eq!(user_version(&conn), 26);

        conn.execute_batch(
            "INSERT INTO AppConfiguration (releaseChannel, xmx) VALUES ('stable', 4096);",
        )
        .unwrap();

        // The stale row: recorded, but its up never ran here. Its down halves
        // the configured heap, undoing a doubling this database never got.
        conn.execute(
            "INSERT INTO _migrations \
             (version, name, checksum, kind, down_sql, data_down, applied_at) \
             VALUES (27, '27_scale_xmx', 'deadbeef', 'breaking', ?1, 'full', 0)",
            ["UPDATE AppConfiguration SET xmx = xmx / 2;"],
        )
        .unwrap();
    }

    {
        let mut conn = open_db(&path);
        let verdict = l25.open(&mut conn, &path).unwrap();
        assert_eq!(
            verdict,
            OpenVerdict::Downgraded,
            "the genuinely applied migration 26 still steps back"
        );
        assert_eq!(user_version(&conn), 25);
        assert_eq!(
            dump_schema(&conn).unwrap(),
            reference,
            "schema is byte-identical to own 25"
        );

        let xmx: i64 = conn
            .query_row("SELECT xmx FROM AppConfiguration", [], |r| r.get(0))
            .unwrap();
        assert_eq!(
            xmx, 4096,
            "the stale row's down must not have run; it would have halved this"
        );
    }
}
