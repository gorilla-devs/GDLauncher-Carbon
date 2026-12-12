/**
 * Reads the version JSON the app cached in `gdl_conf.db`, so verification
 * checks what was installed rather than a second fetch. The core stores the
 * fetched bytes as blobs, one row per cache key (see `version_meta.rs`). The
 * database runs in WAL mode, so a read-only connection here is safe.
 */

import { DatabaseSync } from "node:sqlite"
import path from "node:path"
import type { Processor, SidedDataEntry } from "./processorOutputs.js"

/**
 * Opens `runtimePath`'s `gdl_conf.db` read-only for the duration of `fn` and
 * closes it afterwards. Every read of that database in the suite goes through here.
 */
export function withConfigDb<T>(
  runtimePath: string,
  fn: (db: DatabaseSync) => T
): T {
  const dbPath = path.join(runtimePath, "gdl_conf.db")
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    return fn(db)
  } finally {
    db.close()
  }
}

/**
 * Reads the blob `column` of the row keyed by `id` in `table` and parses it
 * as UTF-8 JSON.
 */
function readBlobRow(
  runtimePath: string,
  table: string,
  column: string,
  id: string,
  notFoundHint: string
): unknown {
  return withConfigDb(runtimePath, (db) => {
    const row = db
      .prepare(`SELECT ${column} FROM ${table} WHERE id = ?`)
      .get(id) as Record<string, unknown> | undefined

    if (!row) {
      throw new Error(
        `no cached row for "${id}" in ${path.join(runtimePath, "gdl_conf.db")} ` +
          `(table ${table}) — ${notFoundHint}`
      )
    }

    const blob = row[column]
    if (!(blob instanceof Uint8Array)) {
      throw new Error(
        `${table}.${column} for "${id}" in ${path.join(runtimePath, "gdl_conf.db")} ` +
          `is not a blob (got ${typeof blob}) — cache row is malformed`
      )
    }

    return JSON.parse(Buffer.from(blob).toString("utf8"))
  })
}

/** The subset of Mojang's version JSON this suite needs off of it. */
export interface CachedVersionInfo {
  assetIndex?: { id?: string; sha1?: string }
  downloads?: { client?: { sha1?: string } }
}

/**
 * Reads the cached vanilla version JSON for `mcVersion`. Take `assetIndex.id`
 * from it: it is not the version id (1.20.1 uses `"5"`).
 */
export function readVersionInfo(
  runtimePath: string,
  mcVersion: string
): CachedVersionInfo {
  return readBlobRow(
    runtimePath,
    "VersionInfoCache",
    "versionInfo",
    mcVersion,
    "the app never downloaded it, or the cache key does not match the version id"
  ) as CachedVersionInfo
}

/** The fields of `daedalus::minecraft::Library` this suite reads. */
export interface CachedLoaderLibrary {
  name: string
  downloads?: { artifact?: { path?: string; size?: number; sha1?: string } }
}

/** The fields of `daedalus::modded::PartialVersionInfo` this suite reads. */
export interface CachedPartialVersionInfo {
  processors?: Processor[]
  data?: Record<string, SidedDataEntry>
  libraries?: CachedLoaderLibrary[]
}

/**
 * Reads the cached loader-version JSON for `cacheId` (`"<loader>-<version>"`)
 * from `PartialVersionInfoCache`, so tests can check what the installed build
 * declares without hardcoding paths.
 */
export function readPartialVersionInfo(
  runtimePath: string,
  cacheId: string
): CachedPartialVersionInfo {
  return readBlobRow(
    runtimePath,
    "PartialVersionInfoCache",
    "partialVersionInfo",
    cacheId,
    "the app never fetched it, or the cache key does not match the loader version string"
  ) as CachedPartialVersionInfo
}

/**
 * Every `PartialVersionInfoCache` id beginning with `prefix`, in insertion
 * order, to find which loader build the app chose. Assert the length before
 * taking `[0]`.
 */
export function listPartialVersionInfoIds(
  runtimePath: string,
  prefix: string
): string[] {
  return withConfigDb(runtimePath, (db) => {
    const rows = db
      .prepare(`SELECT id FROM PartialVersionInfoCache WHERE id LIKE ?`)
      .all(`${prefix}%`) as { id: string }[]

    return rows.map((row) => row.id)
  })
}

/** From `InstanceRow`: `id` is the `FEInstanceId` the rspc API takes;
 *  `shortpath` is the folder name under `<runtimePath>/instances/`. */
export interface InstanceRow {
  id: number
  shortpath: string
}

/**
 * Reads an instance's row by display `name`. Neither field is in the DOM, and
 * the shortpath can differ from the name (`next_folder` sanitises it and adds
 * a suffix on collisions). Throws when more than one row has the name.
 */
export function readInstanceByName(
  runtimePath: string,
  name: string
): InstanceRow {
  return withConfigDb(runtimePath, (db) => {
    const rows = db
      .prepare(`SELECT id, shortpath FROM Instance WHERE name = ?`)
      .all(name) as { id: number; shortpath: string }[]

    if (rows.length === 0) {
      throw new Error(
        `no Instance row named "${name}" in ` +
          `${path.join(runtimePath, "gdl_conf.db")} — was it actually ` +
          "created, and does the name match exactly?"
      )
    }
    if (rows.length > 1) {
      throw new Error(
        `${rows.length} Instance rows named "${name}" in ` +
          `${path.join(runtimePath, "gdl_conf.db")} — every caller in this ` +
          "suite creates its own uniquely-named instance, so a duplicate " +
          "is a test bug worth surfacing, not something to silently pick " +
          "one of"
      )
    }

    const [row] = rows
    return { id: row.id, shortpath: row.shortpath }
  })
}

/** The fields of the `AppConfiguration` settings row that tests read. */
export interface AppConfigurationRow {
  reducedMotion: boolean
}

/**
 * Reads the single `AppConfiguration` row (`id = 0`) from typed columns.
 * Throws when the row is missing.
 */
export function readAppConfiguration(runtimePath: string): AppConfigurationRow {
  return withConfigDb(runtimePath, (db) => {
    const row = db
      .prepare(`SELECT reducedMotion FROM AppConfiguration WHERE id = 0`)
      .get() as { reducedMotion: number | bigint } | undefined

    if (!row) {
      throw new Error(
        `no AppConfiguration row (id=0) in ` +
          `${path.join(runtimePath, "gdl_conf.db")} — this table should ` +
          "always have exactly one row"
      )
    }

    return { reducedMotion: Boolean(row.reducedMotion) }
  })
}
