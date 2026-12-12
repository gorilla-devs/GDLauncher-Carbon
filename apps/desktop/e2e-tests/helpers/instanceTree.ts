/**
 * Snapshots an instance's file tree so a test can assert what a modpack
 * version change did to it and what it left alone. Hashes every file: a
 * modpack instance is small, and the test needs to know which bytes moved.
 */

import { createHash } from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"

export interface TreeEntry {
  size: number
  sha256: string
}

/** Relative forward-slash path -> its size and hash. */
export type Tree = Map<string, TreeEntry>

export interface TreeDiff {
  added: string[]
  removed: string[]
  changed: string[]
  same: string[]
}

async function walk(dir: string, prefix: string, out: Tree): Promise<void> {
  let entries
  try {
    entries = await fs.readdir(dir, { withFileTypes: true })
  } catch (err) {
    // A missing tree is empty: the app creates some folders (such as `mods/`)
    // only when first needed.
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return
    throw err
  }

  for (const entry of entries) {
    const abs = path.join(dir, entry.name)
    const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`

    // Symlinks are recorded as absent, not followed. The modpack code never
    // creates one, and following it could hash the same bytes twice.
    if (entry.isDirectory()) {
      await walk(abs, rel, out)
    } else if (entry.isFile()) {
      const body = await fs.readFile(abs)
      out.set(rel, {
        size: body.byteLength,
        sha256: createHash("sha256").update(body).digest("hex")
      })
    }
  }
}

export async function snapshotTree(dir: string): Promise<Tree> {
  const out: Tree = new Map()
  await walk(dir, "", out)
  return out
}

export function diffTrees(before: Tree, after: Tree): TreeDiff {
  const added: string[] = []
  const removed: string[] = []
  const changed: string[] = []
  const same: string[] = []

  for (const [rel, entry] of after) {
    const prior = before.get(rel)
    if (!prior) added.push(rel)
    else if (prior.sha256 !== entry.sha256) changed.push(rel)
    else same.push(rel)
  }
  for (const rel of before.keys()) {
    if (!after.has(rel)) removed.push(rel)
  }

  return {
    added: added.sort(),
    removed: removed.sort(),
    changed: changed.sort(),
    same: same.sort()
  }
}
