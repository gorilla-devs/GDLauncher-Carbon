import fs from "node:fs/promises"
import { constants } from "node:fs"
import path from "node:path"

/** Errors that mean this user may not change the AppImage's folder. */
const REFUSED = new Set(["EACCES", "EPERM", "EROFS"])

/**
 * electron-updater replaces the running AppImage in its folder. In a folder
 * this user cannot write to (/opt, a read-only mount) that fails only after
 * the core has stopped for the install, so it is checked first.
 */
export async function appImageInstallBlocker(
  appImage: string | undefined
): Promise<"install-folder-read-only" | null> {
  if (!appImage) return null
  try {
    await fs.access(path.dirname(appImage), constants.W_OK | constants.X_OK)
    return null
  } catch (error) {
    return REFUSED.has((error as NodeJS.ErrnoException).code ?? "")
      ? "install-folder-read-only"
      : null
  }
}
