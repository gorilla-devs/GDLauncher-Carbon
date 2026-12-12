import fs from "node:fs/promises"
import path from "node:path"

/**
 * `resources/package-type`, written only into deb and rpm builds. "none":
 * AppImage or unpacked ZIP; "unknown": another package or unreadable.
 */
export type LinuxPackageType = "deb" | "rpm" | "none" | "unknown"

export async function linuxPackageType(
  resourcesPath: string
): Promise<LinuxPackageType> {
  try {
    const packageType = (
      await fs.readFile(path.join(resourcesPath, "package-type"), "utf8")
    ).trim()
    return packageType === "deb" || packageType === "rpm"
      ? packageType
      : "unknown"
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? "none"
      : "unknown"
  }
}

/**
 * The installer leaves its uninstaller next to the program. A copy unpacked
 * from the ZIP has none, and running the installer would add a second copy.
 */
export async function installedOnWindows(execPath: string): Promise<boolean> {
  const { dir, name } = path.parse(execPath)
  try {
    await fs.access(path.join(dir, `Uninstall ${name}.exe`))
    return true
  } catch {
    return false
  }
}

/**
 * Whether electron-updater updates this installation, and whether it asks for
 * an administrator password (deb and rpm go through the package manager).
 */
export function updateCapability(installation: {
  platform: NodeJS.Platform
  packaged: boolean
  /** A Windows copy unpacked from the ZIP. */
  portable: boolean
  appImage: boolean
  packageType: LinuxPackageType
  root: boolean
}): {
  supportsAutoUpdate: boolean
  updateAsksForPassword: boolean
  /** A packaged Windows copy nothing updates. */
  portable: boolean
} {
  const { platform, packaged, portable, appImage, packageType, root } =
    installation
  const systemPackage =
    platform === "linux" && (packageType === "deb" || packageType === "rpm")
  const supportsAutoUpdate =
    platform === "win32"
      ? packaged && !portable
      : platform === "linux"
        ? appImage || systemPackage
        : platform === "darwin" && packaged
  return {
    supportsAutoUpdate,
    updateAsksForPassword: systemPackage && !root,
    portable: platform === "win32" && packaged && portable
  }
}
