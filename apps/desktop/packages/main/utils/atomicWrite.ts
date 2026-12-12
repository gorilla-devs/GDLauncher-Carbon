import fs from "node:fs/promises"
import path from "node:path"
import { randomUUID } from "node:crypto"

/**
 * Writes `data` to a new scratch file beside `target`, then renames it over
 * `target`, so a reader finds the old content or the new one, never part of
 * it. With `sync` the bytes reach the disk before the rename. On failure the
 * scratch file is removed and the error is thrown.
 */
export async function writeFileAtomically(
  target: string,
  data: string,
  options: {
    sync?: boolean
    /** Start of the scratch file's name; `.<target name>` by default. */
    scratchPrefix?: string
    files?: typeof fs
  } = {}
): Promise<void> {
  const files = options.files ?? fs
  const prefix = options.scratchPrefix ?? `.${path.basename(target)}`
  const scratch = path.join(
    path.dirname(target),
    `${prefix}.${randomUUID()}.tmp`
  )
  const handle = await files.open(scratch, "wx", 0o600)
  try {
    try {
      await handle.writeFile(data, "utf8")
      if (options.sync) await handle.sync()
    } finally {
      await handle.close()
    }
    await files.rename(scratch, target)
  } catch (error) {
    await files.unlink(scratch).catch(() => {})
    throw error
  }
}
