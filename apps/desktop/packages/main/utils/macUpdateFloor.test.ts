import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { createRequire } from "node:module"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const require = createRequire(import.meta.url)

const {
  MAC_MINIMUM_SYSTEM_VERSION,
  MAC_MINIMUM_DARWIN_VERSION,
  requireMacFloorInUpdateFiles
} = require("../../../scripts/macUpdateFloor.cjs") as {
  MAC_MINIMUM_SYSTEM_VERSION: string
  MAC_MINIMUM_DARWIN_VERSION: string
  requireMacFloorInUpdateFiles: (packager: unknown) => void
}
const { createUpdateInfoTasks } =
  require("@overwolf/app-builder-lib/out/publish/updateInfoBuilder") as {
    createUpdateInfoTasks: (
      event: unknown,
      publishConfigs: unknown[]
    ) => Promise<{ file: string; info: Record<string, unknown> }[]>
  }
const { Platform } = require("@overwolf/app-builder-lib/out/core") as {
  Platform: { MAC: unknown; LINUX: unknown }
}
const { serializeToYaml } = require("builder-util") as {
  serializeToYaml: (o: unknown, a: boolean, b: boolean) => string
}
const { load } = require("js-yaml") as { load: (s: string) => unknown }
const { AppUpdater } = require("electron-updater/out/AppUpdater") as {
  AppUpdater: { prototype: { checkIfUpdateSupported: (i: unknown) => boolean } }
}

const silent = { _logger: { info: () => {}, warn: () => {} } }

/** Whether the app's updater would take `info` on a system whose kernel reports `release`. */
function offeredOn(release: string, info: unknown) {
  const real = os.release
  os.release = () => release
  try {
    return AppUpdater.prototype.checkIfUpdateSupported.call(silent, info)
  } finally {
    os.release = real
  }
}

describe("the macOS floor of a release", () => {
  let folder: string
  let zip: string

  beforeEach(() => {
    folder = fs.mkdtempSync(path.join(os.tmpdir(), "mac-floor-"))
    zip = path.join(folder, "GDLauncher__2.0.41-beta.1__mac__universal.zip")
    fs.writeFileSync(zip, "zip")
  })
  afterEach(() => fs.rmSync(folder, { recursive: true, force: true }))

  /** The update files the builder makes for one zip, as the updater reads them back. */
  async function updateFiles(platform: unknown, macOptions: object) {
    const packager = {
      platform,
      platformSpecificBuildOptions: macOptions,
      config: { generateUpdatesFilesForAllChannels: true },
      appInfo: { version: "2.0.41-beta.1" },
      info: { metadata: { dependencies: { "electron-updater": "^6.8.3" } } },
      getResource: async () => null
    }
    if (platform === Platform.MAC) requireMacFloorInUpdateFiles(packager)
    const tasks = await createUpdateInfoTasks(
      { packager, file: zip, target: { outDir: folder }, arch: 3 },
      [{ provider: "generic", url: "https://example.invalid", channel: "beta" }]
    )
    return tasks.map((task) => ({
      name: path.basename(task.file),
      info: load(serializeToYaml(task.info, false, true)) as Record<
        string,
        unknown
      >
    }))
  }

  it("is the macOS that Electron starts on", () => {
    expect(MAC_MINIMUM_SYSTEM_VERSION).toBe("13.0")
    // electron-updater compares the kernel version: Darwin 22 is macOS 13.
    expect(MAC_MINIMUM_DARWIN_VERSION).toBe("22.0.0")
  })

  it("is written into every Mac update file", async () => {
    const files = await updateFiles(Platform.MAC, {})
    expect(files.map((f) => f.name).sort()).toEqual([
      "alpha-mac.yml",
      "beta-mac.yml"
    ])
    for (const file of files)
      expect(file.info.minimumSystemVersion).toBe("22.0.0")
  })

  it("keeps the rest of the update file as the builder makes it", async () => {
    const [file] = await updateFiles(Platform.MAC, {})
    expect(file.info).toMatchObject({
      version: "2.0.41-beta.1",
      path: path.basename(zip)
    })
  })

  it("keeps release notes given in the Mac options", async () => {
    const [file] = await updateFiles(Platform.MAC, {
      releaseInfo: { releaseNotes: "Notes" }
    })
    expect(file.info).toMatchObject({
      releaseNotes: "Notes",
      minimumSystemVersion: "22.0.0"
    })
  })

  it("makes the updater skip the release on macOS 12 and older only", async () => {
    const [{ info }] = await updateFiles(Platform.MAC, {})
    expect(offeredOn("20.6.0", info)).toBe(false) // macOS 11
    expect(offeredOn("21.6.0", info)).toBe(false) // macOS 12
    expect(offeredOn("22.0.0", info)).toBe(true) // macOS 13
    expect(offeredOn("22.6.0", info)).toBe(true)
    expect(offeredOn("25.1.0", info)).toBe(true) // macOS 26
  })

  it("leaves the Windows and Linux update files alone", async () => {
    const [file] = await updateFiles(Platform.LINUX, {})
    expect(file.info.minimumSystemVersion).toBeUndefined()
    expect(offeredOn("6.8.0", file.info)).toBe(true)
  })
})
