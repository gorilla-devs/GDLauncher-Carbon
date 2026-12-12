/**
 * Plants `<runtimePath>/gdl_conf.db` in one of the states the migration runner
 * can find at startup, for the recovery tests. Seeds use `journal_mode =
 * DELETE`: a stale `-wal` sidecar would replay old pages into the file.
 */

import { DatabaseSync } from "node:sqlite"
import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import {
  BACKUPS,
  DATABASE,
  PRE_UNDO_SNAPSHOT,
  RESTORED_MARKER
} from "../../packages/main/utils/databaseFiles"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
// helpers -> e2e-tests -> desktop -> apps -> repo root.
const REPO_ROOT = path.resolve(__dirname, "..", "..", "..", "..")
const MIGRATIONS_DIR = path.join(
  REPO_ROOT,
  "crates/carbon_repos/prisma/migrations"
)
const BASELINE_SQL_PATH = path.join(
  REPO_ROOT,
  "crates/carbon_repos/baseline/baseline.sql"
)
const FIRST_MIGRATION_NAME = "20240120134904_init"
const FIRST_MIGRATION_SQL_PATH = path.join(
  MIGRATIONS_DIR,
  FIRST_MIGRATION_NAME,
  "migration.sql"
)

/**
 * The `_STATUS_:` events the core can emit for a fatal or informational DB
 * outcome; each has a seed. `DB_DOWNGRADED` needs a breaking tail whose
 * stored `down_sql` runs and leaves this build's exact schema: an
 * all-additive tail is overlaid with no status line at all.
 */
export type SeedState =
  | "DB_CORRUPT"
  | "BACKWARDS_MIGRATION"
  | "DB_DIVERGED"
  | "DB_DOWNGRADE_FAILED"
  | "DB_DOWNGRADED"
  | "DB_MIGRATION_FAILED"

/**
 * Copy of `compat.rs`'s `CREATE_MIGRATIONS_TABLE`; keep the two in sync. The
 * core runs it as `CREATE TABLE IF NOT EXISTS`, so a mismatch shows up as a
 * column error.
 */
const CREATE_MIGRATIONS_TABLE = `CREATE TABLE IF NOT EXISTS _migrations (
    version INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    checksum TEXT NOT NULL,
    kind TEXT NOT NULL,
    down_sql TEXT,
    data_down TEXT NOT NULL DEFAULT 'full',
    applied_at INTEGER NOT NULL)`

const INSERT_MIGRATION_ROW = `INSERT INTO _migrations
   (version, name, checksum, kind, down_sql, data_down, applied_at)
   VALUES (?, ?, ?, ?, ?, ?, ?)`

interface MigrationRow {
  version: number
  name: string
  checksum: string
  kind: "additive" | "breaking"
  downSql: string | null
  dataDown: string
  appliedAt: number
}

function insertMigrationRow(db: DatabaseSync, row: MigrationRow): void {
  db.prepare(INSERT_MIGRATION_ROW).run(
    row.version,
    row.name,
    row.checksum,
    row.kind,
    row.downSql,
    row.dataDown,
    row.appliedAt
  )
}

/**
 * The number of migration folders in this checkout, one per entry in
 * `get_migrations()`. Counted, not hardcoded, so the "one past this build's
 * count" seeds stay right as migrations are added.
 */
export function migrationCount(): number {
  return fs
    .readdirSync(MIGRATIONS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory()).length
}

/** sha256 as lowercase hex, as `compat.rs`'s `sha256_hex` hashes a
 *  migration's `up_sql`. */
function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex")
}

/**
 * The checksum the core computes for migration 1 (`20240120134904_init`):
 * the raw bytes of its `up_sql` file, which `include_str!` embeds unchanged.
 */
export function firstMigrationRealChecksum(): string {
  return sha256Hex(fs.readFileSync(FIRST_MIGRATION_SQL_PATH))
}

function dbPaths(runtimePath: string) {
  const main = path.join(runtimePath, DATABASE)
  return {
    main,
    wal: `${main}-wal`,
    shm: `${main}-shm`,
    // `<stem>.pre-downgrade.db` beside the main file (`snapshot_path_for`).
    snapshot: path.join(runtimePath, PRE_UNDO_SNAPSHOT),
    // The per-channel copies the core takes before an update, and the record
    // of a restore from one of them.
    backups: BACKUPS.map((name) => path.join(runtimePath, name)),
    marker: path.join(runtimePath, RESTORED_MARKER)
  }
}

/**
 * Removes every file an earlier seed or app run could have left for
 * `gdl_conf.db` (main file, WAL sidecars, pre-downgrade snapshot, channel
 * backups, restore record), then creates the folder. A leftover backup would
 * add a restore step to a screen asserted without one.
 */
function resetRuntimeDb(runtimePath: string): void {
  fs.mkdirSync(runtimePath, { recursive: true })
  const { main, wal, shm, snapshot, backups, marker } = dbPaths(runtimePath)
  for (const f of [main, wal, shm, snapshot, ...backups, marker]) {
    fs.rmSync(f, { force: true })
  }
}

/**
 * Opens `dbFile` read-write in rollback-journal mode, so seeding never
 * creates a `-wal`/`-shm` sidecar.
 */
function openWritable(dbFile: string): DatabaseSync {
  const db = new DatabaseSync(dbFile)
  db.exec("PRAGMA journal_mode = DELETE;")
  return db
}

// ---------------------------------------------------------------------------
// DB_CORRUPT
// ---------------------------------------------------------------------------

/**
 * Not a SQLite file at all; the same bytes the core's own
 * `corrupt_db_file_reports_corrupt_status` test uses for `DB_CORRUPT`.
 */
function seedDbCorrupt(runtimePath: string): void {
  const { main } = dbPaths(runtimePath)
  fs.writeFileSync(
    main,
    Buffer.from("this is definitely not a sqlite database file")
  )
}

// ---------------------------------------------------------------------------
// BACKWARDS_MIGRATION
// ---------------------------------------------------------------------------

/**
 * `user_version` far past the migration count with no `_migrations` rows:
 * the "metadata missing above count" branch of `handle_ahead`.
 * `MigrationSet::open` creates `_migrations` empty itself. A marker table
 * keeps `sqlite_master` non-empty, or the core would install the baseline
 * as on a fresh install.
 */
function seedBackwardsMigration(runtimePath: string): void {
  const { main } = dbPaths(runtimePath)
  const db = openWritable(main)
  try {
    db.exec(`CREATE TABLE __seed_marker (id INTEGER PRIMARY KEY);`)
    // Far past any real count, so this keeps holding as migrations are added.
    const version = migrationCount() + 1_000_000
    db.exec(`PRAGMA user_version = ${version};`)
  } finally {
    db.close()
  }
}

// ---------------------------------------------------------------------------
// DB_DIVERGED
// ---------------------------------------------------------------------------

/** A wrong checksum for the diverged seed; compared against the real one at
 *  seed time. */
const DIVERGED_WRONG_CHECKSUM = "0".repeat(64)

/**
 * A `_migrations` row for version 1 whose checksum does not match
 * `20240120134904_init` (`first_divergent`, checked first for every version
 * up to `min(user_version, count)`). `user_version = 1` keeps it in range.
 */
function seedDbDiverged(runtimePath: string): void {
  const { main } = dbPaths(runtimePath)
  const real = firstMigrationRealChecksum()
  if (DIVERGED_WRONG_CHECKSUM === real) {
    // A seed that matched the real checksum would not diverge at all.
    throw new Error(
      "diverged seed's sentinel checksum accidentally matches the real one"
    )
  }
  const db = openWritable(main)
  try {
    db.exec(CREATE_MIGRATIONS_TABLE)
    insertMigrationRow(db, {
      version: 1,
      name: FIRST_MIGRATION_NAME,
      checksum: DIVERGED_WRONG_CHECKSUM,
      kind: "additive",
      downSql: null,
      dataDown: "full",
      appliedAt: Date.now()
    })
    db.exec(`PRAGMA user_version = 1;`)
  } finally {
    db.close()
  }
}

// ---------------------------------------------------------------------------
// DB_DOWNGRADE_FAILED
// ---------------------------------------------------------------------------

const DOWNGRADE_FAILED_MIGRATION_NAME = "seed_synthetic_breaking_no_down"

/**
 * One `_migrations` row one past this build's count, marked `breaking`
 * with `down_sql = NULL`, which `down_run` refuses. One past, not far past:
 * `handle_ahead` needs a row for every version above the count, or it
 * reports `BackwardsMigration` first.
 */
function seedDbDowngradeFailed(runtimePath: string): void {
  const { main } = dbPaths(runtimePath)
  const db = openWritable(main)
  try {
    addBreakingMigrationWithoutUndo(db)
  } finally {
    db.close()
  }
}

/** Records one breaking migration past this build's count with no stored undo
 *  script, and moves `user_version` to it: see `seedDbDowngradeFailed`. */
function addBreakingMigrationWithoutUndo(db: DatabaseSync): void {
  const version = migrationCount() + 1
  db.exec(CREATE_MIGRATIONS_TABLE)
  insertMigrationRow(db, {
    version,
    name: DOWNGRADE_FAILED_MIGRATION_NAME,
    // The runner never checks this row's checksum (version > count); it is
    // fixed so the unit test can assert it.
    checksum: sha256Hex(`${DOWNGRADE_FAILED_MIGRATION_NAME}@${version}`),
    kind: "breaking",
    downSql: null,
    dataDown: "full",
    appliedAt: Date.now()
  })
  db.exec(`PRAGMA user_version = ${version};`)
}

// ---------------------------------------------------------------------------
// Changes to a database the app itself created
// ---------------------------------------------------------------------------

/** The `FrontendPreference` key the core records the build that last opened
 *  the database under, as `<version>|<migration count>` (`backup.rs`). */
export const LAST_OPENER_KEY = "core.last_opened_by"

/**
 * Takes the app's database at `runtimePath` back one migration, as a build
 * one migration older would hold it: the newest migration's undo script
 * runs, its `_migrations` row goes and `user_version` drops by one, in one
 * transaction (as `run_downs` does), and `lastOpener` is recorded as the
 * last build to open it. Keeps the journal mode and the files beside it.
 */
export function stepBackOneMigration(
  runtimePath: string,
  lastOpener: string
): void {
  const db = new DatabaseSync(dbPaths(runtimePath).main)
  try {
    const version = Number(
      (db.prepare("PRAGMA user_version").get() as { user_version: number })
        .user_version
    )
    const row = db
      .prepare("SELECT down_sql FROM _migrations WHERE version = ?")
      .get(version) as { down_sql: string | null } | undefined
    if (!row?.down_sql) {
      throw new Error(
        `stepBackOneMigration: migration ${version} has no stored undo script`
      )
    }
    db.exec("BEGIN")
    try {
      db.exec(row.down_sql)
      db.prepare("DELETE FROM _migrations WHERE version = ?").run(version)
      db.exec(`PRAGMA user_version = ${version - 1};`)
      db.prepare("UPDATE FrontendPreference SET value = ? WHERE key = ?").run(
        lastOpener,
        LAST_OPENER_KEY
      )
      db.exec("COMMIT")
    } catch (error) {
      db.exec("ROLLBACK")
      throw error
    }
  } finally {
    db.close()
  }
}

/**
 * Leaves the database at `runtimePath` as a newer build would after a breaking
 * migration this build cannot undo (the `DB_DOWNGRADE_FAILED` seed's row), on
 * top of what is there. Unlike `seedDatabase` it keeps the journal mode and
 * every file beside the database, backups included.
 */
export function addNewerMigrationWithoutUndo(runtimePath: string): void {
  const db = new DatabaseSync(dbPaths(runtimePath).main)
  try {
    addBreakingMigrationWithoutUndo(db)
  } finally {
    db.close()
  }
}

// ---------------------------------------------------------------------------
// DB_DOWNGRADED
// ---------------------------------------------------------------------------

/**
 * Builds executable DDL from a `type|name|tbl_name|sql` dump, a port of
 * `schema_dump.rs`'s `executable_statements` (`baseline.sql` is in that dump
 * format, not plain SQL). Tables come first so indexes and triggers find
 * them; `sqlite_` names are skipped because recreating them is an error.
 */
export function executableStatementsFromDump(dump: string): string[] {
  const tables: string[] = []
  const indexes: string[] = []
  const triggers: string[] = []
  const views: string[] = []
  for (const row of parseDump(dump)) {
    if (row.sql === "" || row.name.startsWith("sqlite_")) continue
    const stmt = `${row.sql};`
    if (row.type === "table") tables.push(stmt)
    else if (row.type === "index") indexes.push(stmt)
    else if (row.type === "trigger") triggers.push(stmt)
    else if (row.type === "view") views.push(stmt)
  }
  return [...tables, ...indexes, ...triggers, ...views]
}

interface DumpRow {
  type: string
  name: string
  tblName: string
  sql: string
}

/**
 * Splits like Rust's `str::splitn(n, sep)`: at most `n` pieces, the rest of
 * the line kept in the last one. JS `split(sep, limit)` drops the rest,
 * which would cut any `sql` field containing `|`.
 */
function splitN(line: string, sep: string, n: number): string[] {
  const parts: string[] = []
  let rest = line
  for (let i = 0; i < n - 1; i++) {
    const idx = rest.indexOf(sep)
    if (idx === -1) break
    parts.push(rest.slice(0, idx))
    rest = rest.slice(idx + sep.length)
  }
  parts.push(rest)
  return parts
}

function parseDump(dump: string): DumpRow[] {
  return dump
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => {
      const parts = splitN(line, "|", 4)
      return {
        type: parts[0] ?? "",
        name: parts[1] ?? "",
        tblName: parts[2] ?? "",
        sql: parts[3] ?? ""
      }
    })
}

/**
 * Every table name `baseline.sql` declares: this build's schema at its
 * migration count. Keeps `sqlite_sequence`, which `dump_schema` counts as
 * schema (it only drops `_migrations`, `_prisma_migrations` and
 * `sqlite_stat*`).
 */
export function baselineTableNames(): string[] {
  const dump = fs.readFileSync(BASELINE_SQL_PATH, "utf8")
  return parseDump(dump)
    .filter((row) => row.type === "table")
    .map((row) => row.name)
}

const DOWNGRADE_MIGRATION_NAME = "seed_synthetic_breaking_reversible"
/** A table unrelated to the real schema, standing for the synthetic
 *  migration's "up". */
export const SYNTHETIC_DOWNGRADE_TABLE = "__seed_synthetic_breaking_tail"
const SYNTHETIC_DOWNGRADE_UP_SQL = `CREATE TABLE "${SYNTHETIC_DOWNGRADE_TABLE}" ( "id" INTEGER PRIMARY KEY )`
/** Undoes `SYNTHETIC_DOWNGRADE_UP_SQL` and nothing else; exported so the test
 *  can run it. */
export const SYNTHETIC_DOWNGRADE_DOWN_SQL = `DROP TABLE "${SYNTHETIC_DOWNGRADE_TABLE}";`

/**
 * This build's schema (replayed from `baseline.sql`, which CI checks against
 * the full migration chain) plus one synthetic table, recorded as a
 * `breaking` migration one past this build's count whose `down_sql` drops
 * that table. `down_run` compares the result with this build's reference
 * schema byte for byte, so the seed must start from the real schema.
 */
function seedDbDowngraded(runtimePath: string): void {
  const { main } = dbPaths(runtimePath)
  const version = migrationCount() + 1
  const db = openWritable(main)
  try {
    const dump = fs.readFileSync(BASELINE_SQL_PATH, "utf8")
    const statements = executableStatementsFromDump(dump)
    db.exec(statements.join("\n"))
    db.exec(`${SYNTHETIC_DOWNGRADE_UP_SQL};`)

    db.exec(CREATE_MIGRATIONS_TABLE)
    insertMigrationRow(db, {
      version,
      name: DOWNGRADE_MIGRATION_NAME,
      checksum: sha256Hex(SYNTHETIC_DOWNGRADE_UP_SQL),
      kind: "breaking",
      downSql: SYNTHETIC_DOWNGRADE_DOWN_SQL,
      dataDown: "full",
      appliedAt: Date.now()
    })
    db.exec(`PRAGMA user_version = ${version};`)
  } finally {
    db.close()
  }
}

// ---------------------------------------------------------------------------
// DB_MIGRATION_FAILED
// ---------------------------------------------------------------------------

/**
 * A database with an `AppConfiguration` table already present and
 * `user_version` 0. Migration 1 creates that table without `IF NOT EXISTS`,
 * so the forward apply fails with "table already exists", a plain
 * `SQLITE_ERROR` that the core reports as `DB_MIGRATION_FAILED`, not
 * `DB_CORRUPT`.
 */
function seedDbMigrationFailed(runtimePath: string): void {
  const { main } = dbPaths(runtimePath)
  const db = openWritable(main)
  try {
    db.exec(`CREATE TABLE "AppConfiguration" ( "id" INTEGER PRIMARY KEY );`)
    // user_version 0 sends `MigrationSet::open` down the forward-apply path.
  } finally {
    db.close()
  }
}

/**
 * Plants `<runtimePath>/gdl_conf.db` in `state` (clearing sidecars, snapshot,
 * backups and restore record first), ready for a real app launch to report
 * the matching `_STATUS_:<EVENT>` line.
 */
export async function seedDatabase(
  runtimePath: string,
  state: SeedState
): Promise<void> {
  resetRuntimeDb(runtimePath)
  switch (state) {
    case "DB_CORRUPT":
      return seedDbCorrupt(runtimePath)
    case "BACKWARDS_MIGRATION":
      return seedBackwardsMigration(runtimePath)
    case "DB_DIVERGED":
      return seedDbDiverged(runtimePath)
    case "DB_DOWNGRADE_FAILED":
      return seedDbDowngradeFailed(runtimePath)
    case "DB_DOWNGRADED":
      return seedDbDowngraded(runtimePath)
    case "DB_MIGRATION_FAILED":
      return seedDbMigrationFailed(runtimePath)
  }
}
