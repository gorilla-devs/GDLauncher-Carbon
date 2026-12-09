import { afterEach, describe, expect, it } from "vitest"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import {
  installedOnWindows,
  linuxPackageType,
  updateCapability
} from "./updateCapability"

const folders: string[] = []
afterEach(async () => {
  for (const folder of folders.splice(0))
    await fs.rm(folder, { recursive: true, force: true })
})
async function resources(packageType?: string) {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), "gdl-resources-"))
  folders.push(folder)
  if (packageType !== undefined)
    await fs.writeFile(path.join(folder, "package-type"), packageType)
  return folder
}

describe("the package a Linux install came from", () => {
  it("is the deb or rpm its builder wrote down", async () => {
    expect(await linuxPackageType(await resources("deb"))).toBe("deb")
    expect(await linuxPackageType(await resources("rpm\n"))).toBe("rpm")
  })
  it("is none for an AppImage or an unpacked ZIP, which have no such file", async () => {
    expect(await linuxPackageType(await resources())).toBe("none")
  })
  it("is unknown for a package this builder does not make", async () => {
    expect(await linuxPackageType(await resources("pacman"))).toBe("unknown")
  })
  it("is unknown when the file cannot be read", async () => {
    const folder = await resources()
    await fs.mkdir(path.join(folder, "package-type"))
    expect(await linuxPackageType(folder)).toBe("unknown")
  })
})

describe("a Windows copy the installer installed", () => {
  async function program(...beside: string[]) {
    const folder = await fs.mkdtemp(path.join(os.tmpdir(), "gdl-program-"))
    folders.push(folder)
    for (const name of ["GDLauncher.exe", ...beside])
      await fs.writeFile(path.join(folder, name), "")
    return path.join(folder, "GDLauncher.exe")
  }
  it("has the installer's uninstaller next to the program", async () => {
    expect(
      await installedOnWindows(await program("Uninstall GDLauncher.exe"))
    ).toBe(true)
  })
  it("is not one unpacked from the ZIP, which has no uninstaller", async () => {
    expect(await installedOnWindows(await program())).toBe(false)
    // Another program's uninstaller in the same folder is not this one's.
    expect(await installedOnWindows(await program("Uninstall Other.exe"))).toBe(
      false
    )
  })
})

describe("whether an installation updates itself", () => {
  const linux = {
    platform: "linux" as const,
    packaged: true,
    portable: false,
    appImage: false,
    packageType: "none" as const,
    root: false
  }
  it("does for an AppImage, without a password", () => {
    expect(updateCapability({ ...linux, appImage: true })).toMatchObject({
      supportsAutoUpdate: true,
      updateAsksForPassword: false
    })
  })
  it("does for a deb or rpm install, which the system asks a password for", () => {
    for (const packageType of ["deb", "rpm"] as const)
      expect(updateCapability({ ...linux, packageType })).toMatchObject({
        supportsAutoUpdate: true,
        updateAsksForPassword: true
      })
  })
  it("asks root for no password", () => {
    expect(
      updateCapability({ ...linux, packageType: "deb", root: true })
    ).toMatchObject({ supportsAutoUpdate: true, updateAsksForPassword: false })
  })
  it("does not for an unpacked ZIP or a package of another kind", () => {
    for (const packageType of ["none", "unknown"] as const)
      expect(updateCapability({ ...linux, packageType })).toMatchObject({
        supportsAutoUpdate: false,
        updateAsksForPassword: false
      })
  })
  it("does on Windows for a copy the installer installed", () => {
    const windows = { ...linux, platform: "win32" as const }
    expect(updateCapability(windows)).toMatchObject({
      supportsAutoUpdate: true,
      portable: false
    })
  })
  it("does not on Windows for a copy unpacked from the ZIP", () => {
    const windows = { ...linux, platform: "win32" as const, portable: true }
    expect(updateCapability(windows)).toMatchObject({
      supportsAutoUpdate: false,
      portable: true
    })
  })
  it("does on macOS", () => {
    expect(
      updateCapability({ ...linux, platform: "darwin" }).supportsAutoUpdate
    ).toBe(true)
  })
  it("does not for a build that is not packaged", () => {
    for (const platform of ["win32", "darwin"] as const)
      expect(
        updateCapability({ ...linux, platform, packaged: false })
          .supportsAutoUpdate
      ).toBe(false)
  })
})
