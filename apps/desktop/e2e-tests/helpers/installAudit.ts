/**
 * Parses `.install_audit/audit.txt`, written on every modpack install, version
 * change or repair: what the latest pass did to each file, and why. `null`
 * means no pass ran. Every path has a leading `/`.
 */

import fs from "node:fs/promises"
import path from "node:path"

export type SkipReason =
  | "deleted-by-user"
  | "modified-by-user"
  | "in-save-folder"
  | "disabled-by-user"
  | "already-present"
  | "case-aliased-with-tracked-path"

export interface AuditSkip {
  file: string
  reason: SkipReason
  /** Present only on `modified-by-user`. */
  originalMd5?: string
  /** Present only on `modified-by-user`. */
  currentMd5?: string
}

export interface InstallAudit {
  skipped: AuditSkip[]
  deleted: string[]
  replaced: string[]
  created: string[]
  /** Kept because it already matched the target, and not one of the
   *  `skipped` reasons above. */
  unchanged: string[]
  /** A disabled twin (`*.jar.disabled`) a repair restored to its enabled
   *  path. Only a repair produces these. */
  reEnabled: string[]
  /** Untracked paths the user ticked in the repair preview's cleanup list. */
  userRemoved: string[]
}

const SECTIONS = {
  "Files that could not be replaced:": "skipped",
  "Files deleted:": "deleted",
  "Files replaced:": "replaced",
  "Files created:": "created",
  "Files unchanged:": "unchanged",
  "Files re-enabled:": "reEnabled",
  "Files removed at user request:": "userRemoved"
} as const

const REASONS: Record<string, SkipReason> = {
  "deleted by user": "deleted-by-user",
  "modified by user": "modified-by-user",
  "files in /saves will never be modified": "in-save-folder",
  "disabled by user": "disabled-by-user",
  "already present": "already-present",
  "case-aliased with a tracked path": "case-aliased-with-tracked-path"
}

export function parseInstallAudit(text: string): InstallAudit {
  const audit: InstallAudit = {
    skipped: [],
    deleted: [],
    replaced: [],
    created: [],
    unchanged: [],
    reEnabled: [],
    userRemoved: []
  }

  let section: keyof typeof audit | undefined
  let currentSkip: AuditSkip | undefined

  for (const line of text.split("\n")) {
    const heading = SECTIONS[line.trim() as keyof typeof SECTIONS]
    if (heading) {
      section = heading
      currentSkip = undefined
      continue
    }

    if (line.startsWith("     original md5: ")) {
      const last = currentSkip
      if (section !== "skipped" || last?.reason !== "modified-by-user") {
        throw new Error(`orphaned md5 continuation line: ${line}`)
      }
      last.originalMd5 = line.slice("     original md5: ".length).trim()
      continue
    }
    if (line.startsWith("     current md5:  ")) {
      const last = currentSkip
      if (section !== "skipped" || last?.reason !== "modified-by-user") {
        throw new Error(`orphaned md5 continuation line: ${line}`)
      }
      last.currentMd5 = line.slice("     current md5:  ".length).trim()
      continue
    }

    if (!line.startsWith(" - ") || !section) continue
    const body = line.slice(" - ".length)

    if (section !== "skipped") {
      audit[section].push(body)
      continue
    }

    // Split on the LAST colon-space, not the first: a filename may contain a
    // colon and the reason never does.
    const cut = body.lastIndexOf(": ")
    if (cut === -1) throw new Error(`unparseable audit skip line: ${line}`)
    const file = body.slice(0, cut)
    const rawReason = body.slice(cut + 2)
    const reason = REASONS[rawReason]
    if (!Object.prototype.hasOwnProperty.call(REASONS, rawReason)) {
      throw new Error(
        `unrecognised audit skip reason "${rawReason}" on line: ${line}`
      )
    }
    currentSkip = { file, reason }
    audit.skipped.push(currentSkip)
  }

  return audit
}

export async function readInstallAudit(
  instanceRoot: string
): Promise<InstallAudit | null> {
  const file = path.join(instanceRoot, ".install_audit", "audit.txt")
  try {
    return parseInstallAudit(await fs.readFile(file, "utf8"))
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null
    throw err
  }
}
