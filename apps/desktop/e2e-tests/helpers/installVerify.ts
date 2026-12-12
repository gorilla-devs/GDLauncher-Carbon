/**
 * Verifies that a Minecraft install under a runtime path is correct on disk,
 * independent of what the app reported. Layout (see `carbon_rt_path`):
 * - client jar: `libraries/net/minecraft/client/<id>/<id>.jar`
 * - asset indexes: `assets/indexes/<indexId>.json`
 * - asset objects (modern): `assets/objects/<hash[0..2]>/<hash>`
 * - asset objects (legacy/virtual): `assets/virtual/<indexId>/<name>`
 * - libraries: `libraries/<maven-style-relative-path>`
 *
 * The asset layout follows the index's own `"virtual"` field, never the
 * version id.
 */

import { createHash } from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"
import type { CachedVersionInfo } from "./versionCache.js"

export interface VerifyResult {
  ok: boolean
  problems: string[]
}

interface RawAssetsIndex {
  virtual?: boolean
  objects?: Record<string, { hash: string; size: number }>
}

/** Objects hashed per asset index, chosen deterministically (see `sampleKeys`). */
const HASH_SAMPLE_SIZE = 20

/** Concurrent filesystem operations in flight for existence sweeps. */
const CONCURRENCY = 64

function okResult(): VerifyResult {
  return { ok: true, problems: [] }
}

function failResult(problems: string[]): VerifyResult {
  return { ok: false, problems }
}

export async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.access(target)
    return true
  } catch {
    return false
  }
}

/** Runs `fn` over `items` with bounded concurrency, preserving result order. */
async function mapConcurrent<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length)
  let cursor = 0

  async function worker(): Promise<void> {
    while (cursor < items.length) {
      const current = cursor
      cursor += 1
      results[current] = await fn(items[current], current)
    }
  }

  const workerCount = Math.max(1, Math.min(limit, items.length))
  await Promise.all(Array.from({ length: workerCount }, () => worker()))
  return results
}

export async function sha1OfFile(filePath: string): Promise<string> {
  const data = await fs.readFile(filePath)
  return createHash("sha1").update(data).digest("hex")
}

export function clientJarPath(runtimePath: string, versionId: string): string {
  return path.join(
    runtimePath,
    "libraries",
    "net",
    "minecraft",
    "client",
    versionId,
    `${versionId}.jar`
  )
}

export function assetIndexPath(runtimePath: string, indexId: string): string {
  return path.join(runtimePath, "assets", "indexes", `${indexId}.json`)
}

/** Content-addressed path for a modern (non-virtual) asset object. */
export function assetObjectPath(runtimePath: string, hash: string): string {
  return path.join(runtimePath, "assets", "objects", hash.slice(0, 2), hash)
}

/** Real-filename path for a legacy/virtual asset object. */
export function virtualAssetPath(
  runtimePath: string,
  indexId: string,
  name: string
): string {
  return path.join(runtimePath, "assets", "virtual", indexId, name)
}

export async function verifyClientJar(
  runtimePath: string,
  versionId: string,
  expectedSha1?: string
): Promise<VerifyResult> {
  const jarPath = clientJarPath(runtimePath, versionId)

  if (!(await pathExists(jarPath))) {
    return failResult([`client jar missing at ${jarPath}`])
  }

  if (expectedSha1) {
    const actual = await sha1OfFile(jarPath)
    if (actual.toLowerCase() !== expectedSha1.toLowerCase()) {
      return failResult([
        `client jar at ${jarPath} has sha1 ${actual}, expected ${expectedSha1}`
      ])
    }
  }

  return okResult()
}

/**
 * Picks up to `sampleSize` keys by sorting `keys` and striding across them,
 * so two runs over the same index sample the same objects.
 */
export function sampleKeys(
  keys: readonly string[],
  sampleSize: number = HASH_SAMPLE_SIZE
): string[] {
  if (keys.length <= sampleSize) {
    return [...keys].sort()
  }

  const sorted = [...keys].sort()
  const stride = sorted.length / sampleSize
  const picked: string[] = []
  const seenIndices = new Set<number>()

  for (let i = 0; i < sampleSize; i++) {
    const index = Math.min(sorted.length - 1, Math.floor(i * stride))
    if (!seenIndices.has(index)) {
      seenIndices.add(index)
      picked.push(sorted[index])
    }
  }

  return picked
}

export async function verifyAssetIndex(
  runtimePath: string,
  indexId: string,
  expectedSha1: string | undefined
): Promise<VerifyResult> {
  const indexPath = assetIndexPath(runtimePath, indexId)

  if (!(await pathExists(indexPath))) {
    return failResult([`asset index missing at ${indexPath}`])
  }

  if (
    typeof expectedSha1 !== "string" ||
    !/^[0-9a-f]{40}$/i.test(expectedSha1)
  ) {
    return failResult([
      `asset index at ${indexPath} has missing or invalid expected sha1 — cannot verify its identity`
    ])
  }

  // Hash and parse the same read of the file.
  let raw: Buffer
  try {
    raw = await fs.readFile(indexPath)
  } catch (err) {
    return failResult([
      `cannot read asset index at ${indexPath}: ${err instanceof Error ? err.message : String(err)}`
    ])
  }
  const actualSha1 = createHash("sha1").update(raw).digest("hex")
  if (actualSha1 !== expectedSha1.toLowerCase()) {
    return failResult([
      `asset index at ${indexPath} has sha1 ${actualSha1}, expected ${expectedSha1}`
    ])
  }
  let parsed: RawAssetsIndex
  try {
    parsed = JSON.parse(raw.toString("utf8")) as RawAssetsIndex
  } catch (err) {
    return failResult([
      `asset index at ${indexPath} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`
    ])
  }

  // A missing `objects` key (a truncated or wrong file) and an empty map (a
  // hollow index) are reported separately. No real index has zero objects.
  if (
    parsed === null ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    parsed.objects === undefined ||
    parsed.objects === null ||
    typeof parsed.objects !== "object" ||
    Array.isArray(parsed.objects)
  ) {
    return failResult([
      `asset index at ${indexPath} has no "objects" key (missing or malformed — likely a truncated or wrong-shaped file)`
    ])
  }

  const objects = parsed.objects
  const names = Object.keys(objects)

  if (names.length === 0) {
    return failResult([
      `asset index at ${indexPath} has an empty "objects" map (no assets listed — no legitimate asset index is empty)`
    ])
  }

  // Only the index's `"virtual"` flag decides the layout, never the version id.
  const isVirtual = parsed.virtual === true

  const resolveObjectPath = (name: string, hash: string): string =>
    isVirtual
      ? virtualAssetPath(runtimePath, indexId, name)
      : assetObjectPath(runtimePath, hash)

  const problems: string[] = []
  const missingNames = new Set<string>()

  // An entry that is `null` or has no string `hash` cannot be resolved to a
  // path; report it for that name instead of throwing out of `mapConcurrent`.
  const validNames: string[] = []
  for (const name of names) {
    const obj = objects[name] as { hash?: unknown } | null | undefined
    if (!obj || typeof obj.hash !== "string" || obj.hash.length === 0) {
      problems.push(
        `asset index at ${indexPath} has an invalid entry for "${name}" ` +
          `(missing or non-string "hash") — cannot verify this object`
      )
      continue
    }
    validNames.push(name)
  }

  const existence = await mapConcurrent(
    validNames,
    CONCURRENCY,
    async (name) => {
      const obj = objects[name]
      const objectPath = resolveObjectPath(name, obj.hash)
      const exists = await pathExists(objectPath)
      return { name, obj, objectPath, exists }
    }
  )

  for (const entry of existence) {
    if (!entry.exists) {
      missingNames.add(entry.name)
      problems.push(
        `asset object "${entry.name}" (hash ${entry.obj.hash}) missing at ${entry.objectPath}`
      )
    }
  }

  // Existence is checked for every object above; hashing them all would
  // dominate the test's cost, so hash a fixed sample.
  const presentNames = validNames.filter((name) => !missingNames.has(name))
  const sample = sampleKeys(presentNames)

  const hashResults = await mapConcurrent(sample, CONCURRENCY, async (name) => {
    const obj = objects[name]
    const objectPath = resolveObjectPath(name, obj.hash)
    const actual = await sha1OfFile(objectPath)
    return { name, obj, objectPath, actual }
  })

  for (const entry of hashResults) {
    if (entry.actual.toLowerCase() !== entry.obj.hash.toLowerCase()) {
      problems.push(
        `sampled asset object "${entry.name}" at ${entry.objectPath} has sha1 ${entry.actual}, expected ${entry.obj.hash}`
      )
    }
  }

  return problems.length ? failResult(problems) : okResult()
}

export async function verifyLibrariesPresent(
  runtimePath: string,
  relativePaths: string[]
): Promise<VerifyResult> {
  const problems = await mapConcurrent(
    relativePaths,
    CONCURRENCY,
    async (relativePath) => {
      const libraryPath = path.join(runtimePath, "libraries", relativePath)
      try {
        const stat = await fs.stat(libraryPath)
        if (stat.isFile()) return undefined
        const kind = stat.isDirectory() ? "a directory" : "not a regular file"
        return `library at ${libraryPath} is ${kind}, not a file — cannot verify it`
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT")
          return `library missing at ${libraryPath}`
        return `cannot stat library at ${libraryPath}: ${error instanceof Error ? error.message : String(error)}`
      }
    }
  )
  const failures = problems.filter((p): p is string => p !== undefined)
  return failures.length ? failResult(failures) : okResult()
}

/**
 * Asserts that none of `relativePaths` exists under `runtimePath/libraries`,
 * so a test can prove a deletion happened before asserting a restore.
 */
export async function verifyLibrariesAbsent(
  runtimePath: string,
  relativePaths: string[]
): Promise<VerifyResult> {
  const results = await mapConcurrent(
    relativePaths,
    CONCURRENCY,
    async (relativePath) => {
      const libraryPath = path.join(runtimePath, "libraries", relativePath)
      return {
        relativePath,
        libraryPath,
        exists: await pathExists(libraryPath)
      }
    }
  )

  const problems = results
    .filter((r) => r.exists)
    .map(
      (r) =>
        `expected ${r.relativePath} to have been deleted, but ${r.libraryPath} still exists`
    )

  return problems.length ? failResult(problems) : okResult()
}

/** Used by both install specs; the expected index hash comes from cached metadata. */
export async function verifyCachedVanillaInstall(
  runtimePath: string,
  versionId: string,
  cached: CachedVersionInfo
): Promise<VerifyResult> {
  const assetIndexId = cached.assetIndex?.id
  const expectedAssetIndexSha1 = cached.assetIndex?.sha1
  const expectedClientSha1 = cached.downloads?.client?.sha1
  if (!assetIndexId || !expectedClientSha1) {
    return failResult([
      `cached version JSON for "${versionId}" is missing assetIndex.id or downloads.client.sha1 — cannot verify the install on disk`
    ])
  }
  const [client, assets] = await Promise.all([
    verifyClientJar(runtimePath, versionId, expectedClientSha1),
    verifyAssetIndex(runtimePath, assetIndexId, expectedAssetIndexSha1)
  ])
  const problems = [...client.problems, ...assets.problems]
  return problems.length ? failResult(problems) : okResult()
}
