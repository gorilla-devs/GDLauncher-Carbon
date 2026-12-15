/**
 * Picks the Minecraft versions an install suite run covers: pinned versions on
 * real format boundaries plus a seeded random sample of other releases, so a
 * run is reproducible from its seed. 1.6.4 is the newest release whose asset
 * index is virtual (`legacy`); 1.7.10 and 1.12.2 are pre-1.13 on LWJGL 2;
 * 1.16.5 and 1.20.1 are post-1.13 on LWJGL 3.
 */

/**
 * `pickMatrix` adds the manifest's newest release on top of this list, so no
 * "latest" id belongs here.
 */
export const PINNED_VERSIONS: readonly string[] = [
  "1.6.4",
  "1.7.10",
  "1.12.2",
  "1.16.5",
  "1.20.1"
]

export interface ManifestVersion {
  id: string
  type: string
}

export interface MatrixEntry {
  id: string
  source: "pinned" | "random"
}

/**
 * Seeded PRNG (mulberry32): the same seed gives the same floats in [0, 1) on
 * every platform. Every seeded draw in the e2e suite uses it.
 */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export function pickMatrix(
  versions: ManifestVersion[],
  opts: { seed: number; randomCount: number }
): MatrixEntry[] {
  // First occurrence wins, including its metadata; deduplicate before any draw.
  const seenIds = new Set<string>()
  const uniqueVersions = versions.filter((version) => {
    if (seenIds.has(version.id)) return false
    seenIds.add(version.id)
    return true
  })
  const newestRelease = uniqueVersions.find((v) => v.type === "release")

  const pinnedIds = [...PINNED_VERSIONS]
  if (newestRelease && !pinnedIds.includes(newestRelease.id)) {
    pinnedIds.push(newestRelease.id)
  }
  const pinnedSet = new Set(pinnedIds)

  // Manifest order, filtered down to the pinned ids actually present.
  const pinnedEntries: MatrixEntry[] = uniqueVersions
    .filter((v) => pinnedSet.has(v.id))
    .map((v) => ({ id: v.id, source: "pinned" as const }))

  // Random candidates: releases only, excluding anything already pinned.
  const pool = uniqueVersions
    .filter((v) => v.type === "release" && !pinnedSet.has(v.id))
    .map((v) => v.id)

  const drawCount = Math.min(opts.randomCount, pool.length)
  const random = mulberry32(opts.seed)

  // Seeded Fisher-Yates partial shuffle, taking from the front.
  for (let i = 0; i < drawCount; i++) {
    const j = i + Math.floor(random() * (pool.length - i))
    ;[pool[i], pool[j]] = [pool[j], pool[i]]
  }
  const randomEntries: MatrixEntry[] = pool
    .slice(0, drawCount)
    .map((id) => ({ id, source: "random" as const }))

  return [...pinnedEntries, ...randomEntries]
}

export function encodeMatrix(entries: MatrixEntry[]): string {
  return JSON.stringify(entries)
}

export function decodeMatrix(raw: string): MatrixEntry[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    throw new Error(
      `decodeMatrix: invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err }
    )
  }

  if (!Array.isArray(parsed)) {
    throw new Error("decodeMatrix: expected a JSON array")
  }

  parsed.forEach((entry, i) => {
    if (
      typeof entry !== "object" ||
      entry === null ||
      typeof (entry as Record<string, unknown>).id !== "string" ||
      ((entry as Record<string, unknown>).source !== "pinned" &&
        (entry as Record<string, unknown>).source !== "random")
    ) {
      throw new Error(
        `decodeMatrix: entry at index ${i} is not a valid MatrixEntry: ${JSON.stringify(entry)}`
      )
    }
  })

  return parsed as MatrixEntry[]
}
