import { afterEach, describe, expect, it } from "vitest"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { linuxPackageType, updateCapability } from "./updateCapability"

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
    expect(updateCapability({ ...linux, appImage: true })).toEqual({
      supportsAutoUpdate: true,
      updateAsksForPassword: false
    })
  })
  it("does for a deb or rpm install, which the system asks a password for", () => {
    for (const packageType of ["deb", "rpm"] as const)
      expect(updateCapability({ ...linux, packageType })).toEqual({
        supportsAutoUpdate: true,
        updateAsksForPassword: true
      })
  })
  it("asks root for no password", () => {
    expect(
      updateCapability({ ...linux, packageType: "deb", root: true })
    ).toEqual({ supportsAutoUpdate: true, updateAsksForPassword: false })
  })
  it("does not for an unpacked ZIP or a package of another kind", () => {
    for (const packageType of ["none", "unknown"] as const)
      expect(updateCapability({ ...linux, packageType })).toEqual({
        supportsAutoUpdate: false,
        updateAsksForPassword: false
      })
  })
  it("does on Windows unless the build is the portable one", () => {
    const windows = { ...linux, platform: "win32" as const }
    expect(updateCapability(windows).supportsAutoUpdate).toBe(true)
    expect(
      updateCapability({ ...windows, portable: true }).supportsAutoUpdate
    ).toBe(false)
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
