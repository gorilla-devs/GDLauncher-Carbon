//! The open plan: what a build will do with a database, read without changing
//! it, and the runner doing exactly what the plan names.

use carbon_repos::compat::{
    MigrationDef, MigrationKind, MigrationSet, OpenPlan, OpenVerdict, RefusalKind, sha256_hex,
};
use rusqlite::{Connection, params};
use std::path::{Path, PathBuf};

/// The real floor list (the first 25 historical migrations), the "old binary".
fn base() -> MigrationSet {
    let mut set = carbon_repos::get_migrations().0;
    assert!(set.migrations.len() >= 25);
    set.migrations.truncate(25);
    set
}

/// Clones a set and appends synthetic migrations, the "new binary".
fn extend(base: &MigrationSet, extra: &[MigrationDef]) -> MigrationSet {
    let mut migrations = base.migrations.clone();
    migrations.extend_from_slice(extra);
    MigrationSet { migrations }
}

/// A temp file DB with a stable path, so down-run snapshotting has a file to copy.
fn temp_db() -> (tempfile::TempDir, PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("gdl_conf.db");
    (dir, path)
}

const ADD_WIDGET: MigrationDef = MigrationDef {
    name: "26_add_widget",
    up_sql: "CREATE TABLE Widget (id INTEGER PRIMARY KEY, label TEXT);",
    down_sql: Some("DROP TABLE Widget;"),
    kind: MigrationKind::Additive,
    data_down: "full",
};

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

/// Every state the plan names, each built into its own file at `path`.
#[derive(Debug, Clone, Copy)]
enum State {
    Empty,
    Legacy,
    Behind,
    AtCount,
    AdditiveAhead,
    BreakingAhead,
    AheadWithoutMetadata,
    TamperedChecksum,
}

const STATES: [State; 8] = [
    State::Empty,
    State::Legacy,
    State::Behind,
    State::AtCount,
    State::AdditiveAhead,
    State::BreakingAhead,
    State::AheadWithoutMetadata,
    State::TamperedChecksum,
];

fn migrate(path: &Path, set: &MigrationSet) {
    let mut conn = Connection::open(path).unwrap();
    conn.pragma_update(None, "journal_mode", "WAL").unwrap();
    set.to_latest(&mut conn).unwrap();
}

fn build(state: State, path: &Path) {
    let set = base();
    match state {
        State::Empty => drop(Connection::open(path).unwrap()),
        State::Legacy => legacy(path, &set),
        State::Behind => {
            let mut behind = base();
            behind.migrations.truncate(23);
            migrate(path, &behind);
        }
        State::AtCount => migrate(path, &set),
        State::AdditiveAhead => migrate(path, &extend(&set, &[ADD_WIDGET])),
        State::BreakingAhead => migrate(path, &extend(&set, &[ADD_WIDGET, DROP_WIDGET_LABEL])),
        State::AheadWithoutMetadata => {
            migrate(path, &extend(&set, &[ADD_WIDGET]));
            Connection::open(path)
                .unwrap()
                .execute("DELETE FROM _migrations WHERE version = 26", [])
                .unwrap();
        }
        State::TamperedChecksum => {
            migrate(path, &set);
            Connection::open(path)
                .unwrap()
                .execute(
                    "UPDATE _migrations SET checksum = 'deadbeef' WHERE version = 3",
                    [],
                )
                .unwrap();
        }
    }
}

/// The 2.0.40 shape: the first 25 migrations applied, Prisma's completed
/// history beside them, no `_migrations` table and `user_version` 0.
fn legacy(path: &Path, set: &MigrationSet) {
    let conn = Connection::open(path).unwrap();
    conn.pragma_update(None, "journal_mode", "WAL").unwrap();
    for def in &set.migrations[..25] {
        conn.execute_batch(def.up_sql).unwrap();
    }
    conn.execute_batch(
        "CREATE TABLE _prisma_migrations (
            id TEXT PRIMARY KEY NOT NULL,
            checksum TEXT NOT NULL,
            finished_at DATETIME,
            migration_name TEXT NOT NULL,
            logs TEXT,
            rolled_back_at DATETIME,
            started_at DATETIME NOT NULL DEFAULT current_timestamp,
            applied_steps_count INTEGER UNSIGNED NOT NULL DEFAULT 0
        )",
    )
    .unwrap();
    for (index, def) in set.migrations[..25].iter().enumerate() {
        let version = index as i32 + 1;
        conn.execute(
            "INSERT INTO _prisma_migrations (id, checksum, finished_at, migration_name, applied_steps_count)
             VALUES (?1, ?2, ?3, ?4, 1)",
            params![
                format!("attempt-{version}"),
                set.checksum(version),
                1_712_000_000_000_i64 + i64::from(version),
                def.name
            ],
        )
        .unwrap();
    }
}

fn expected_plan(state: State) -> OpenPlan {
    match state {
        State::Empty => OpenPlan::Fresh,
        State::Legacy => OpenPlan::Legacy,
        State::Behind => OpenPlan::Forward { from: 23 },
        State::AtCount => OpenPlan::Current,
        State::AdditiveAhead => OpenPlan::AheadAdditive,
        State::BreakingAhead => OpenPlan::AheadBreaking,
        State::AheadWithoutMetadata => OpenPlan::MissingMetadata,
        State::TamperedChecksum => OpenPlan::Diverged { version: 3 },
    }
}

/// The main file's hash after folding the WAL into it, and every row of
/// `sqlite_master`.
fn fingerprint(conn: &Connection, path: &Path) -> (String, Vec<(String, String, Option<String>)>) {
    conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()))
        .unwrap();
    let hash = sha256_hex(&std::fs::read(path).unwrap());
    let rows = conn
        .prepare("SELECT type, name, sql FROM sqlite_master ORDER BY type, name")
        .unwrap()
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    (hash, rows)
}

#[test]
fn plan_names_each_state_without_touching_the_database() {
    for state in STATES {
        let (_d, path) = temp_db();
        build(state, &path);
        let conn = Connection::open(&path).unwrap();
        let before = fingerprint(&conn, &path);

        let plan = base().plan(&conn).unwrap();

        assert_eq!(plan, expected_plan(state), "plan for {state:?}");
        assert_eq!(
            fingerprint(&conn, &path),
            before,
            "plan changed the database for {state:?}"
        );
    }
}

#[test]
fn open_does_what_the_plan_says() {
    for state in STATES {
        if matches!(state, State::Legacy) {
            // A legacy history is converted by the caller before open runs.
            continue;
        }
        let (_d, path) = temp_db();
        build(state, &path);
        let mut conn = Connection::open(&path).unwrap();
        let set = base();
        let plan = set.plan(&conn).unwrap();

        let verdict = set.open(&mut conn, &path).unwrap();

        let expected = match plan {
            OpenPlan::Fresh
            | OpenPlan::Forward { .. }
            | OpenPlan::Current
            | OpenPlan::AheadAdditive => OpenVerdict::Proceed,
            OpenPlan::AheadBreaking => OpenVerdict::Downgraded,
            OpenPlan::MissingMetadata => OpenVerdict::Refuse(RefusalKind::BackwardsMigration),
            OpenPlan::Diverged { version } => {
                OpenVerdict::Refuse(RefusalKind::Diverged { version })
            }
            OpenPlan::Legacy => unreachable!(),
        };
        assert_eq!(verdict, expected, "open for {state:?}");
    }
}

#[test]
fn the_two_plan_questions_agree_with_the_variants() {
    let cases = [
        (OpenPlan::Fresh, false, false),
        (OpenPlan::Legacy, true, true),
        (OpenPlan::Forward { from: 3 }, true, true),
        (OpenPlan::Current, false, true),
        (OpenPlan::AheadAdditive, false, true),
        (OpenPlan::AheadBreaking, false, false),
        (OpenPlan::MissingMetadata, false, false),
        (OpenPlan::Diverged { version: 3 }, false, false),
    ];
    for (plan, forward, without_undo) in cases {
        assert_eq!(plan.changes_format_forward(), forward, "{plan:?}");
        assert_eq!(plan.opens_without_undo(), without_undo, "{plan:?}");
    }
}
