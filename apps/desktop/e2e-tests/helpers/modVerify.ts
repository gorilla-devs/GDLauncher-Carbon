/**
 * Checks a mod on disk in an instance's `mods/` folder. A disabled mod has
 * `.disabled` appended to its full name; a missing `mods/` is reported, not
 * thrown.
 */

import type { Dirent } from "node:fs"
import fs from "node:fs/promises"
import path from "node:path"
import { pathExists, sha1OfFile } from "./installVerify.js"

export interface ModVerifyResult {
  ok: boolean
  problems: string[]
}

/** Literal suffix the app appends to a mod's filename to disable it in place. */
const DISABLED_SUFFIX = ".disabled"

function okResult(): ModVerifyResult {
  return { ok: true, problems: [] }
}

function failResult(problems: string[]): ModVerifyResult {
  return { ok: false, problems }
}

/** Path a mod would live at while enabled. */
function enabledModPath(modsDir: string, filename: string): string {
  return path.join(modsDir, filename)
}

/** Path the same mod would live at while disabled. */
function disabledModPath(modsDir: string, filename: string): string {
  return path.join(modsDir, `${filename}${DISABLED_SUFFIX}`)
}

/**
 * True if `candidate` resolves at or under `dir`, so a `filename` such as
 * `"../outside.jar"` cannot verify a file outside `mods/`.
 */
function isWithinDir(dir: string, candidate: string): boolean {
  const relative = path.relative(path.resolve(dir), path.resolve(candidate))
  return (
    relative === "" ||
    (!relative.startsWith("..") && !path.isAbsolute(relative))
  )
}

/**
 * Verifies that `opts.filename` exists under `modsDir`, enabled or disabled
 * (use `verifyModEnabled` for the state). Optionally checks size and/or sha1
 * of whichever variant is found.
 */
export async function verifyModInstalled(
  modsDir: string,
  opts: { filename: string; expectedSize?: number; expectedSha1?: string }
): Promise<ModVerifyResult> {
  const { filename, expectedSize, expectedSha1 } = opts

  if (!(await pathExists(modsDir))) {
    return failResult([`mods directory does not exist at ${modsDir}`])
  }

  const enabledPath = enabledModPath(modsDir, filename)
  const disabledPath = disabledModPath(modsDir, filename)

  if (
    !isWithinDir(modsDir, enabledPath) ||
    !isWithinDir(modsDir, disabledPath)
  ) {
    return failResult([
      `mod filename "${filename}" resolves outside ${modsDir} (to ${enabledPath}) — refusing to verify a path escaping the mods directory`
    ])
  }

  const [existsEnabled, existsDisabled] = await Promise.all([
    pathExists(enabledPath),
    pathExists(disabledPath)
  ])

  if (!existsEnabled && !existsDisabled) {
    return failResult([
      `mod "${filename}" missing from ${modsDir} (checked ${enabledPath} and ${disabledPath})`
    ])
  }

  // The app never produces both variants (enable_mod refuses to rename onto
  // an existing file), so report it.
  if (existsEnabled && existsDisabled) {
    return failResult([
      `mod "${filename}" exists both enabled at ${enabledPath} and disabled at ${disabledPath} — ambiguous state`
    ])
  }

  const actualPath = existsEnabled ? enabledPath : disabledPath

  // Something exists at that path, but it could be a directory, which would
  // make the sha1 read throw `EISDIR`; check the type first.
  const stat = await fs.stat(actualPath)
  if (!stat.isFile()) {
    const kind = stat.isDirectory() ? "a directory" : "not a regular file"
    return failResult([
      `mod "${filename}" at ${actualPath} is ${kind}, not a file — cannot verify it`
    ])
  }

  const problems: string[] = []

  if (expectedSize !== undefined) {
    if (stat.size !== expectedSize) {
      problems.push(
        `mod "${filename}" at ${actualPath} has size ${stat.size}, expected ${expectedSize}`
      )
    }
  }

  // `!== undefined`, not truthiness: an empty `expectedSha1` is a caller
  // error, not "nothing to check".
  if (expectedSha1 !== undefined) {
    const actual = await sha1OfFile(actualPath)
    if (actual.toLowerCase() !== expectedSha1.toLowerCase()) {
      problems.push(
        `mod "${filename}" at ${actualPath} has sha1 ${actual}, expected ${expectedSha1}`
      )
    }
  }

  return problems.length ? failResult(problems) : okResult()
}

/**
 * Verifies that `filename`'s enabled/disabled state on disk matches
 * `enabled`. A missing file is reported as missing, never as disabled.
 */
export async function verifyModEnabled(
  modsDir: string,
  filename: string,
  enabled: boolean
): Promise<ModVerifyResult> {
  if (!(await pathExists(modsDir))) {
    return failResult([`mods directory does not exist at ${modsDir}`])
  }

  const enabledPath = enabledModPath(modsDir, filename)
  const disabledPath = disabledModPath(modsDir, filename)

  if (
    !isWithinDir(modsDir, enabledPath) ||
    !isWithinDir(modsDir, disabledPath)
  ) {
    return failResult([
      `mod filename "${filename}" resolves outside ${modsDir} (to ${enabledPath}) — refusing to verify a path escaping the mods directory`
    ])
  }

  // A directory at either path is still a twin, and still ambiguous.
  const variants = await Promise.all(
    [enabledPath, disabledPath].map(async (target) => {
      try {
        return { stat: await fs.stat(target), problem: undefined }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT")
          return { stat: undefined, problem: undefined }
        return {
          stat: undefined,
          problem: `cannot stat mod at ${target}: ${error instanceof Error ? error.message : String(error)}`
        }
      }
    })
  )
  const statProblems = variants.flatMap((v) => (v.problem ? [v.problem] : []))
  if (statProblems.length) return failResult(statProblems)
  const existsEnabled = variants[0].stat !== undefined
  const existsDisabled = variants[1].stat !== undefined

  if (!existsEnabled && !existsDisabled) {
    return failResult([
      `mod "${filename}" not found in ${modsDir} (neither enabled at ${enabledPath} nor disabled at ${disabledPath} — cannot verify its enabled state)`
    ])
  }

  if (existsEnabled && existsDisabled) {
    return failResult([
      `mod "${filename}" exists both enabled at ${enabledPath} and disabled at ${disabledPath} — ambiguous state`
    ])
  }

  const actualPath = existsEnabled ? enabledPath : disabledPath
  const stat = variants[existsEnabled ? 0 : 1].stat!
  if (!stat.isFile()) {
    const kind = stat.isDirectory() ? "a directory" : "not a regular file"
    return failResult([
      `mod "${filename}" at ${actualPath} is ${kind}, not a file — cannot verify its enabled state`
    ])
  }

  const actuallyEnabled = existsEnabled

  if (actuallyEnabled !== enabled) {
    return failResult([
      `mod "${filename}" is ${actuallyEnabled ? "enabled" : "disabled"} on disk, expected ${
        enabled ? "enabled" : "disabled"
      }`
    ])
  }

  return okResult()
}

/**
 * Lists mod files (`*.jar` and `*.jar.disabled`) directly under `modsDir`,
 * sorted. A `modsDir` that does not exist yet means zero files; any other
 * `readdir` failure is thrown, so delete checks never pass on a folder that
 * was never read.
 */
export async function listModFiles(modsDir: string): Promise<string[]> {
  let entries: Dirent[]

  try {
    entries = await fs.readdir(modsDir, { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return []
    }
    throw error
  }

  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .filter(
      (name) => name.endsWith(".jar") || name.endsWith(`.jar${DISABLED_SUFFIX}`)
    )
    .sort()
}
