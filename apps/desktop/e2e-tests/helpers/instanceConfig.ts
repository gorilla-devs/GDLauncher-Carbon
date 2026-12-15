/**
 * Reads an instance's `instance.json` at the instance root (schema `v1`):
 * snake_case fields, `game_configuration.version` either
 * `{ release, modloaders }` or a custom string, and `modpack` one flat object
 * (`{ "platform", "project_id", "version_id", "locked" }`, CurseForge with
 * `file_id`).
 */

import fs from "node:fs/promises"
import path from "node:path"

export interface OnDiskModLoader {
  type: string
  version: string
}

/** `instance.json`'s `modpack` key. Paired `modrinthX`/`curseforgeX` fields,
 *  the unused pair `null`, because Modrinth ids are strings and CurseForge
 *  ids are numbers. */
export interface OnDiskModpackInfo {
  platform: "modrinth" | "curseforge"
  /** Set only when `platform === "modrinth"`. */
  modrinthProjectId: string | null
  /** Set only when `platform === "modrinth"`: the pinned version
   *  (`ModrinthModpack.version_id`). */
  modrinthVersionId: string | null
  /** Set only when `platform === "curseforge"`. */
  curseforgeProjectId: number | null
  /** Set only when `platform === "curseforge"`: the pinned file
   *  (`CurseforgeModpack.file_id`). */
  curseforgeFileId: number | null
  /** `unlockModpack` (`helpers/modpacks.ts`) can set this to `false`; the UI
   *  has no control to set it back. */
  locked: boolean
}

export interface OnDiskInstanceConfig {
  name: string
  /** `game_configuration.version.release`, or `null` for a custom version
   *  string or no version at all. */
  mcVersion: string | null
  modloaders: OnDiskModLoader[]
  /** `seconds_played`, rewritten by `update_playtime`. A never-played
   *  instance may omit the key, which reads as 0. */
  secondsPlayed: number
  /** `null` for a plain instance; a missing key reads the same. */
  modpack: OnDiskModpackInfo | null
}

interface RawStandardVersion {
  release?: string
  modloaders?: OnDiskModLoader[]
}

/** Raw `modpack` key. `project_id` is a string (Modrinth) or a number
 *  (CurseForge), depending on `platform`. */
interface RawModpackInfo {
  platform?: "Curseforge" | "Modrinth"
  project_id?: string | number
  version_id?: string
  file_id?: number
  locked?: boolean
}

interface RawV1Config {
  name?: string
  seconds_played?: number
  game_configuration?: {
    version?: RawStandardVersion | string | null
  }
  modpack?: RawModpackInfo | null
}

/**
 * Maps the raw `modpack` key to `OnDiskModpackInfo`. Throws on a `platform`
 * other than `"Curseforge"` or `"Modrinth"`, so schema drift fails by name.
 * `configPath` is only for the message.
 */
function parseModpack(
  raw: RawModpackInfo | null | undefined,
  configPath: string
): OnDiskModpackInfo | null {
  if (!raw) return null

  if (raw.platform === "Modrinth") {
    return {
      platform: "modrinth",
      modrinthProjectId:
        typeof raw.project_id === "string" ? raw.project_id : null,
      modrinthVersionId: raw.version_id ?? null,
      curseforgeProjectId: null,
      curseforgeFileId: null,
      locked: raw.locked ?? false
    }
  }
  if (raw.platform === "Curseforge") {
    return {
      platform: "curseforge",
      modrinthProjectId: null,
      modrinthVersionId: null,
      curseforgeProjectId:
        typeof raw.project_id === "number" ? raw.project_id : null,
      curseforgeFileId: raw.file_id ?? null,
      locked: raw.locked ?? false
    }
  }

  throw new Error(
    `readInstanceConfig: ${configPath} has a "modpack" object with an ` +
      `unrecognised "platform" (got ${JSON.stringify(raw.platform)}) — ` +
      'expected "Curseforge" or "Modrinth"'
  )
}

/**
 * Reads and parses `<instanceRoot>/instance.json`. Throws on a missing or
 * malformed file: `create_instance` writes it before returning.
 */
export async function readInstanceConfig(
  instanceRoot: string
): Promise<OnDiskInstanceConfig> {
  const configPath = path.join(instanceRoot, "instance.json")

  let raw: string
  try {
    raw = await fs.readFile(configPath, "utf8")
  } catch (error) {
    throw new Error(
      `readInstanceConfig: could not read ${configPath}: ` +
        `${(error as Error).message}`,
      { cause: error }
    )
  }

  let parsed: RawV1Config
  try {
    parsed = JSON.parse(raw) as RawV1Config
  } catch (error) {
    throw new Error(
      `readInstanceConfig: ${configPath} is not valid JSON: ` +
        `${(error as Error).message}`,
      { cause: error }
    )
  }

  if (typeof parsed.name !== "string") {
    throw new Error(
      `readInstanceConfig: ${configPath} has no string "name" field ` +
        `(got ${JSON.stringify(parsed.name)})`
    )
  }

  const version = parsed.game_configuration?.version
  const isStandard =
    typeof version === "object" && version !== null && "release" in version

  return {
    name: parsed.name,
    mcVersion: isStandard ? (version.release ?? null) : null,
    modloaders: isStandard ? (version.modloaders ?? []) : [],
    secondsPlayed:
      typeof parsed.seconds_played === "number" ? parsed.seconds_played : 0,
    modpack: parseModpack(parsed.modpack, configPath)
  }
}
