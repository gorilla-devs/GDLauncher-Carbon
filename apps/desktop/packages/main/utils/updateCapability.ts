import fs from "node:fs/promises"
import path from "node:path"

/**
 * What the builder wrote into `resources/package-type`, which only a deb or
 * rpm has. "none" is an AppImage or an unpacked ZIP; "unknown" is a package
 * this builder does not make, or a file that cannot be read.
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
 * Whether the Windows installer put this copy where it is: the installer
 * leaves its uninstaller next to the program. A copy unpacked from the ZIP has
 * none, and the installer run for it would install a second copy elsewhere
 * and leave this one as it was.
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
 * Whether electron-updater installs updates for this installation, and
 * whether the system asks for an administrator password when it does: a deb
 * or rpm is installed through the system's package manager, which only root
 * may run.
 */
export function updateCapability(installation: {
  platform: NodeJS.Platform
  packaged: boolean
  /** A Windows copy the installer did not install: unpacked from the ZIP. */
  portable: boolean
  appImage: boolean
  packageType: LinuxPackageType
  root: boolean
}): {
  supportsAutoUpdate: boolean
  updateAsksForPassword: boolean
  /** A packaged Windows copy that nothing updates. */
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
