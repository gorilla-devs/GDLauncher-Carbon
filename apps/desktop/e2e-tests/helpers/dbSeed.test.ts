import { DatabaseSync } from "node:sqlite"
import fs from "node:fs/promises"
import fsSync from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import {
  baselineTableNames,
  firstMigrationRealChecksum,
  migrationCount,
  seedDatabase,
  SYNTHETIC_DOWNGRADE_DOWN_SQL,
  SYNTHETIC_DOWNGRADE_TABLE,
  type SeedState
} from "./dbSeed.js"
import { withConfigDb } from "./versionCache.js"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
// helpers -> e2e-tests -> desktop -> apps -> repo root, as in dbSeed.ts.
const REPO_ROOT = path.resolve(__dirname, "..", "..", "..", "..")
const MIGRATIONS_DIR = path.join(
  REPO_ROOT,
  "crates/carbon_repos/prisma/migrations"
)
const LIB_RS_PATH = path.join(REPO_ROOT, "crates/carbon_repos/src/lib.rs")
const FIRST_MIGRATION_SQL_PATH = path.join(
  REPO_ROOT,
  "crates/carbon_repos/prisma/migrations/20240120134904_init/migration.sql"
)

/**
 * Reads the migration names from `get_migrations()` in
 * `crates/carbon_repos/src/lib.rs`, so `migrationCount()` (which counts
 * `prisma/migrations/` folders and feeds the seeds) is checked against the
 * source the Rust classifier uses. Handles both entry forms:
 * `historical_migration!("<name>")` and `MigrationDef { name: "<name>", ... }`.
 */
function migrationNamesFromRustSource(): string[] {
  const source = fsSync.readFileSync(LIB_RS_PATH, "utf8")

  const fnStart = source.indexOf("pub fn get_migrations()")
  if (fnStart === -1) {
    throw new Error(
      "migrationNamesFromRustSource: could not find `pub fn get_migrations()` in lib.rs — has it moved or been renamed?"
    )
  }
  const bodyStart = source.indexOf("{", fnStart)

  // Count braces: the body has nested `{}`, so the first `}` is not its end.
  let depth = 0
  let bodyEnd = -1
  for (let i = bodyStart; i < source.length; i++) {
    if (source[i] === "{") depth++
    else if (source[i] === "}") {
      depth--
      if (depth === 0) {
        bodyEnd = i
        break
      }
    }
  }
  if (bodyEnd === -1) {
    throw new Error(
      "migrationNamesFromRustSource: unbalanced braces while scanning get_migrations()'s body"
    )
  }

  const body = source.slice(bodyStart, bodyEnd)
  const names = new Set<string>()
  for (const m of body.matchAll(/historical_migration!\(\s*"([^"]+)"\s*\)/g)) {
    names.add(m[1])
  }
  for (const m of body.matchAll(/name:\s*"([^"]+)"/g)) {
    names.add(m[1])
  }

  if (names.size === 0) {
    throw new Error(
      "migrationNamesFromRustSource: parsed zero migration names out of get_migrations() — the parser is broken, not the source"
    )
  }

  return [...names]
}

let runtimePath: string

beforeEach(async () => {
  runtimePath = await fs.mkdtemp(path.join(os.tmpdir(), "gdl-e2e-dbseed-"))
})

afterEach(async () => {
  await fs.rm(runtimePath, { recursive: true, force: true })
})

function dbFile(): string {
  return path.join(runtimePath, "gdl_conf.db")
}

function walFile(): string {
  return `${dbFile()}-wal`
}

function shmFile(): string {
  return `${dbFile()}-shm`
}

/** Every table/index/trigger/view name currently in `sqlite_master`. */
function sqliteMasterNames(db: DatabaseSync): string[] {
  return (
    db.prepare(`SELECT name FROM sqlite_master`).all() as { name: string }[]
  ).map((r) => r.name)
}

/** Only the `type = 'table'` names; indexes, triggers and views share the
 *  namespace. */
function sqliteMasterTableNames(db: DatabaseSync): string[] {
  return (
    db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as {
      name: string
    }[]
  ).map((r) => r.name)
}

function userVersion(db: DatabaseSync): number {
  return (db.prepare(`PRAGMA user_version`).get() as { user_version: number })
    .user_version
}

describe("migrationCount() independent cross-check", () => {
  it("the migration directory listing, get_migrations()'s Rust source, and migrationCount() all name the same migrations", () => {
    const fromSource = migrationNamesFromRustSource()
    const fromDirs = fsSync
      .readdirSync(MIGRATIONS_DIR, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)

    // Compare sets, not counts, so a renamed folder is caught.
    expect(new Set(fromDirs)).toEqual(new Set(fromSource))

    // The seeds depend on `migrationCount()` matching the source.
    expect(migrationCount()).toBe(fromSource.length)
  })
})

// Seeding writes real databases with the whole baseline schema; on a slow
// Windows CI disk six seeds took 7.7 s, past vitest's 5 s default.
describe("seedDatabase", { timeout: 30_000 }, () => {
  it("clears a stale WAL sidecar from a previous run before seeding", async () => {
    // Leftovers from a previous run: a main file plus WAL sidecars. The next
    // app open must not replay stale pages from them.
    await fs.writeFile(dbFile(), "old main file")
    await fs.writeFile(walFile(), "stale wal contents")
    await fs.writeFile(shmFile(), "stale shm contents")

    await seedDatabase(runtimePath, "DB_CORRUPT")

    expect(fsSync.existsSync(walFile())).toBe(false)
    expect(fsSync.existsSync(shmFile())).toBe(false)
  })

  describe("DB_CORRUPT", () => {
    it("writes a file that is not a valid SQLite database", async () => {
      await seedDatabase(runtimePath, "DB_CORRUPT")

      const bytes = await fs.readFile(dbFile())
      // A corrupt file must not start with SQLite's 16-byte magic header, or
      // the core would not see NotADatabase and report DB_CORRUPT.
      const sqliteMagic = Buffer.from("SQLite format 3\0", "latin1")
      expect(bytes.subarray(0, 16).equals(sqliteMagic)).toBe(false)

      // SQLite reads the header lazily, so opening does not throw; the first
      // query must.
      const db = new DatabaseSync(dbFile(), { readOnly: true })
      try {
        expect(() => db.prepare(`SELECT * FROM sqlite_master`).get()).toThrow()
      } finally {
        db.close()
      }
    })

    it("leaves no WAL sidecars behind", async () => {
      await seedDatabase(runtimePath, "DB_CORRUPT")
      expect(fsSync.existsSync(walFile())).toBe(false)
      expect(fsSync.existsSync(shmFile())).toBe(false)
    })
  })

  describe("BACKWARDS_MIGRATION", () => {
    it("has a non-empty schema, user_version far ahead of any real count, and no _migrations table", async () => {
      await seedDatabase(runtimePath, "BACKWARDS_MIGRATION")

      withConfigDb(runtimePath, (db) => {
        const names = sqliteMasterNames(db)
        // sqlite_master must be non-empty (else `MigrationSet::open` takes the
        // fresh-install path) but lack `_migrations`, which the core then
        // creates empty: the state `BACKWARDS_MIGRATION` needs.
        expect(names.length).toBeGreaterThan(0)
        expect(names).not.toContain("_migrations")

        expect(userVersion(db)).toBeGreaterThan(migrationCount())
      })
    })
  })

  describe("DB_DIVERGED", () => {
    it("records a version-1 checksum that does not match this binary's real one", async () => {
      await seedDatabase(runtimePath, "DB_DIVERGED")

      withConfigDb(runtimePath, (db) => {
        expect(userVersion(db)).toBe(1)

        const row = db
          .prepare(
            `SELECT version, checksum FROM _migrations WHERE version = 1`
          )
          .get() as { version: number; checksum: string } | undefined

        expect(row).toBeDefined()
        expect(row!.checksum).not.toBe(firstMigrationRealChecksum())
        // Shaped like a sha256 hex digest, though the value is wrong.
        expect(row!.checksum).toMatch(/^[0-9a-f]{64}$/)
      })
    })
  })

  describe("DB_DOWNGRADE_FAILED", () => {
    it("records one breaking migration past this binary's count with no stored down", async () => {
      await seedDatabase(runtimePath, "DB_DOWNGRADE_FAILED")

      // Taken from the Rust source, not `migrationCount()`, so a mismatch
      // between the two is caught.
      const count = migrationNamesFromRustSource().length
      withConfigDb(runtimePath, (db) => {
        expect(userVersion(db)).toBe(count + 1)

        const row = db
          .prepare(
            `SELECT version, kind, down_sql FROM _migrations WHERE version = ?`
          )
          .get(count + 1) as
          | { version: number; kind: string; down_sql: string | null }
          | undefined

        expect(row).toBeDefined()
        expect(row!.kind).toBe("breaking")
        expect(row!.down_sql).toBeNull()

        // Nothing recorded at or below this binary's count, so the state is
        // reached only through "breaking migration ahead with no down", never
        // DB_DIVERGED.
        const belowCount = db
          .prepare(`SELECT COUNT(*) AS n FROM _migrations WHERE version <= ?`)
          .get(count) as { n: number }
        expect(belowCount.n).toBe(0)
      })
    })
  })

  describe("DB_DOWNGRADED", () => {
    it("carries this binary's real baseline schema plus one reversible breaking migration", async () => {
      await seedDatabase(runtimePath, "DB_DOWNGRADED")

      // Taken from the Rust source, as above.
      const count = migrationNamesFromRustSource().length
      const realTables = new Set(baselineTableNames())

      withConfigDb(runtimePath, (db) => {
        expect(userVersion(db)).toBe(count + 1)

        const row = db
          .prepare(`SELECT kind, down_sql FROM _migrations WHERE version = ?`)
          .get(count + 1) as { kind: string; down_sql: string } | undefined

        expect(row).toBeDefined()
        expect(row!.kind).toBe("breaking")
        expect(row!.down_sql).toBe(SYNTHETIC_DOWNGRADE_DOWN_SQL)

        const names = new Set(sqliteMasterTableNames(db))
        // Every real baseline table is present...
        for (const table of realTables) {
          expect(names.has(table)).toBe(true)
        }
        // ...plus the synthetic table the down-run must find and reverse.
        expect(names.has(SYNTHETIC_DOWNGRADE_TABLE)).toBe(true)
      })

      // Run the down_sql `down_run` would execute and check it leaves this
      // binary's baseline table set, which `down_run`'s schema comparison
      // requires.
      const db = new DatabaseSync(dbFile())
      try {
        db.exec(SYNTHETIC_DOWNGRADE_DOWN_SQL)
        const namesAfter = new Set(sqliteMasterTableNames(db))
        namesAfter.delete("_migrations")
        expect(namesAfter).toEqual(realTables)
      } finally {
        db.close()
      }
    })
  })

  describe("DB_MIGRATION_FAILED", () => {
    it("leaves a pre-existing AppConfiguration table colliding with migration 1, at user_version 0", async () => {
      await seedDatabase(runtimePath, "DB_MIGRATION_FAILED")

      withConfigDb(runtimePath, (db) => {
        expect(userVersion(db)).toBe(0)
        expect(sqliteMasterNames(db)).toContain("AppConfiguration")
      })

      // Replaying migration 1's up_sql against this file must fail with
      // "already exists", as `apply_pending`'s forward loop does.
      const migrationSql = await fs.readFile(FIRST_MIGRATION_SQL_PATH, "utf8")
      const db = new DatabaseSync(dbFile())
      try {
        let thrown: unknown
        try {
          db.exec(migrationSql)
        } catch (e) {
          thrown = e
        }
        expect(thrown).toBeDefined()
        expect(String(thrown)).toMatch(/already exists/i)
      } finally {
        db.close()
      }
    })
  })

  it("clears a stale pre-downgrade snapshot before seeding", async () => {
    const snapshotPath = path.join(runtimePath, "gdl_conf.pre-downgrade.db")
    await fs.writeFile(snapshotPath, "stale snapshot from a previous session")

    await seedDatabase(runtimePath, "DB_CORRUPT")

    expect(fsSync.existsSync(snapshotPath)).toBe(false)
  })

  it("clears stale backups and the restore record before seeding", async () => {
    const stale = [
      "gdl_conf.backup-stable.db",
      "gdl_conf.backup-beta.db",
      "gdl_conf.backup-alpha.db",
      "gdl_conf.backup-snapshot.db",
      "gdl_conf.restored.json"
    ].map((name) => path.join(runtimePath, name))
    for (const file of stale)
      await fs.writeFile(file, "from a previous session")

    await seedDatabase(runtimePath, "DB_DIVERGED")

    for (const file of stale) expect(fsSync.existsSync(file)).toBe(false)
  })

  it("every SeedState is handled without throwing", async () => {
    const states: SeedState[] = [
      "DB_CORRUPT",
      "BACKWARDS_MIGRATION",
      "DB_DIVERGED",
      "DB_DOWNGRADE_FAILED",
      "DB_DOWNGRADED",
      "DB_MIGRATION_FAILED"
    ]
    for (const state of states) {
      await expect(seedDatabase(runtimePath, state)).resolves.toBeUndefined()
    }
  })
})
