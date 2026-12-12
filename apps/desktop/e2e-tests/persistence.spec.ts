/**
 * An instance, an app setting, an enabled mod and a disabled mod survive a
 * real restart, checked through the app and on disk (see "Persistence tests"
 * in the README). Own runtime path, since the relaunch kills the core.
 */

import path from "node:path"
import { expect, test } from "@playwright/test"
import type { ElectronApplication, Page } from "playwright"
import {
  attachCoreLogOnFailure,
  isCoreModulePresent,
  launchApp,
  relaunchApp,
  type LaunchOptions
} from "./fixtures/electronApp.js"
import { startHarness, stopHarness } from "./fixtures/mockIdp.js"
import { completeLogin, dismissStartupModals } from "./fixtures/login.js"
import { resolveModsDir } from "./fixtures/installedInstance.js"
import { byInstanceName, byTestId, TEST_IDS } from "./helpers/selectors.js"
import {
  createInstanceViaUi,
  waitForInstallComplete
} from "./helpers/instances.js"
import {
  readAppConfiguration,
  readInstanceByName
} from "./helpers/versionCache.js"
import { readInstanceConfig } from "./helpers/instanceConfig.js"
import {
  installModIntoInstance,
  openAddonPage,
  openInstanceAddons,
  searchForMod,
  toggleModEnabled,
  type InstalledMod
} from "./helpers/mods.js"
import { verifyModEnabled, verifyModInstalled } from "./helpers/modVerify.js"

const INSTANCE_NAME = "gdl-e2e-persistence"
const MC_VERSION = "1.20.1"
const LOADER = "fabric"

/** Modrinth project id of Fabric API, the "installed mod" case. */
const FABRIC_API_PROJECT_ID = "P7dR8mSH"

/** Modrinth project id of Mod Menu (Fabric and Quilt, 1.20.1), the "disabled
 *  mod" case: a second file, so one enabled and one disabled mod are present. */
const MOD_MENU_PROJECT_ID = "mOgUt4GM"

async function goToLibrary(page: Page): Promise<void> {
  await page.click(byTestId(TEST_IDS.navbarLogo))
  await expect(page.locator(byTestId(TEST_IDS.libraryRoot))).toBeVisible()
}

/**
 * Runs `action` and waits up to `DETAILS_SETTLE_TIMEOUT` for a fresh
 * `instance.getInstanceDetails` response: "Add Addons" clicked before it
 * settles opens the Shaders search instead of Mods.
 */
const DETAILS_SETTLE_TIMEOUT = 15_000

async function waitForInstanceDetailsResponse(
  page: Page,
  action: () => Promise<void>
): Promise<void> {
  let settled = false
  const onResponse = (r: import("@playwright/test").Response) => {
    if (r.url().includes("instance.getInstanceDetails")) settled = true
  }
  page.on("response", onResponse)
  try {
    await action()
    await expect
      .poll(() => settled, { timeout: DETAILS_SETTLE_TIMEOUT })
      .toBe(true)
  } catch {
    // A slow response is not a failure (see the doc comment).
  } finally {
    page.off("response", onResponse)
  }
}

/**
 * Installs `projectId` from Modrinth into `instanceName` through the UI and
 * returns the app's record for it. Call it from the library.
 */
async function installModrinthMod(
  page: Page,
  instanceName: string,
  opts: { projectId: string; query: string }
): Promise<InstalledMod> {
  await waitForInstanceDetailsResponse(page, () =>
    openInstanceAddons(page, instanceName).then(() => {})
  )
  await searchForMod(page, { platform: "modrinth", query: opts.query })
  await openAddonPage(page, opts.projectId)
  await installModIntoInstance(page, { instanceName })

  const mods = await openInstanceAddons(page, instanceName)
  const installed = mods.find((m) => m.modrinthProjectId === opts.projectId)
  if (!installed) {
    throw new Error(
      `installModrinthMod: instance.getInstanceMods for "${instanceName}" ` +
        `has no entry matching Modrinth project ${opts.projectId} after ` +
        `install (got ${JSON.stringify(mods)})`
    )
  }
  return installed
}

/**
 * Clicks `instanceName`'s tile in the library and returns the
 * `instance.getInstanceDetails` response the navigation triggers: the app's
 * own answer for the instance's name and version.
 */
async function readInstanceDetailsViaUi(
  page: Page,
  instanceName: string
): Promise<{ name: string; version: string | null }> {
  const responsePromise = page.waitForResponse(
    (r) => r.url().includes("instance.getInstanceDetails"),
    { timeout: 15_000 }
  )
  await page.click(byInstanceName(instanceName))
  const response = await responsePromise

  const body = (await response.json()) as {
    result?: {
      type?: string
      data?: { name?: string; version?: string | null }
    }
  }
  if (body.result?.type === "error") {
    throw new Error(
      `readInstanceDetailsViaUi: instance.getInstanceDetails returned an ` +
        `rspc error for "${instanceName}": ${JSON.stringify(body.result.data)}`
    )
  }
  const data = body.result?.data
  if (!data || typeof data.name !== "string") {
    throw new Error(
      `readInstanceDetailsViaUi: instance.getInstanceDetails response for ` +
        `"${instanceName}" has no usable result.data (got ${JSON.stringify(body)})`
    )
  }
  return { name: data.name, version: data.version ?? null }
}

test.describe("state survives a restart", () => {
  // eslint-disable-next-line no-empty-pattern
  test("an instance, a setting, an installed mod, and a disabled mod all survive a real app restart", async ({}, testInfo) => {
    expect(isCoreModulePresent()).toBeTruthy()

    const harness = await startHarness()
    const launchOpts: LaunchOptions = {
      runtimePath: harness.runtimePath,
      userDataPath: harness.userDataPath,
      runId: harness.runId,
      baseApi: `${harness.mock.url}/gdl`,
      e2eAuthBase: harness.mock.url,
      e2eEntitlementKey: harness.entitlementKeyPath,
      e2eUpdateFeed: `${harness.mock.url}/updates/`
    }

    let current: {
      app: ElectronApplication
      page: Page
      pageErrors: Error[]
    } | null = null

    let bodyDone = false
    try {
      current = await launchApp(launchOpts)
      await completeLogin(current.page, harness)
      await dismissStartupModals(current.page)

      // Setup: write the four things before the restart.

      await test.step("create the instance", async () => {
        await createInstanceViaUi(current!.page, {
          name: INSTANCE_NAME,
          version: MC_VERSION,
          loader: LOADER
        })
        await waitForInstallComplete(current!.page, INSTANCE_NAME)
      })

      await test.step("change a setting", async () => {
        const page = current!.page
        await page.click(byTestId(TEST_IDS.navbarSettings))

        // `Switch` renders a zero-size checkbox that cannot take a click, so
        // the click goes to the wrapper and `toBeChecked()` reads the input.
        const toggleWrapper = page.locator(
          byTestId(TEST_IDS.settingsReducedMotionToggle)
        )
        const toggleInput = toggleWrapper.locator('input[type="checkbox"]')
        // The value must change from the default (`false`), so the check after
        // the restart sees a real write.
        await expect(toggleInput, {
          message:
            "setup: reducedMotion is already checked before this test " +
            "touched it — the post-restart assertion could not tell a real " +
            "persisted change from the untouched default"
        }).not.toBeChecked()

        const responsePromise = page.waitForResponse(
          (r) => r.url().includes("settings.setSettings"),
          { timeout: 15_000 }
        )
        await toggleWrapper.click()
        const response = await responsePromise
        const body = (await response.json()) as {
          result?: { type?: string; data?: unknown }
        }
        if (body.result?.type === "error") {
          throw new Error(
            `setup: settings.setSettings returned an rspc error: ` +
              JSON.stringify(body.result.data)
          )
        }
        await expect(toggleInput).toBeChecked()

        await goToLibrary(page)
      })

      let installedMod: InstalledMod | undefined
      await test.step("install a mod, leave it enabled", async () => {
        installedMod = await installModrinthMod(current!.page, INSTANCE_NAME, {
          projectId: FABRIC_API_PROJECT_ID,
          query: "fabric api"
        })

        const modsDir = resolveModsDir(harness.runtimePath, INSTANCE_NAME)
        const result = await verifyModInstalled(modsDir, {
          filename: installedMod.filename,
          expectedSize: installedMod.fileSize,
          expectedSha1: installedMod.sha1 ?? undefined
        })
        if (!result.ok) {
          throw new Error(
            `setup: installed mod failed disk verification before the ` +
              `restart even happened:\n` +
              result.problems.map((p) => `  - ${p}`).join("\n")
          )
        }
      })

      let disabledMod: InstalledMod | undefined
      await test.step("install a second mod and disable it", async () => {
        const installed = await installModrinthMod(
          current!.page,
          INSTANCE_NAME,
          { projectId: MOD_MENU_PROJECT_ID, query: "mod menu" }
        )
        disabledMod = installed

        await toggleModEnabled(current!.page, installed.filename, false)

        const modsDir = resolveModsDir(harness.runtimePath, INSTANCE_NAME)
        const result = await verifyModEnabled(
          modsDir,
          installed.filename,
          false
        )
        if (!result.ok) {
          throw new Error(
            `setup: disabling the second mod did not reach disk before the ` +
              `restart even happened:\n` +
              result.problems.map((p) => `  - ${p}`).join("\n")
          )
        }
      })

      expect(current.pageErrors, {
        message:
          "an uncaught renderer exception happened during setup, before " +
          "the restart this test exists to check was even reached"
      }).toEqual([])

      // The restart.

      current = await test.step("restart the app", async () => {
        return relaunchApp(current!, launchOpts)
      })

      await dismissStartupModals(current.page)

      // Checks, all read after the relaunch.

      await test.step("assertion 1: the instance", async () => {
        const ui = await readInstanceDetailsViaUi(current!.page, INSTANCE_NAME)
        expect(ui.name, "instance name via instance.getInstanceDetails").toBe(
          INSTANCE_NAME
        )
        expect(
          ui.version,
          "instance Minecraft version via instance.getInstanceDetails"
        ).toBe(MC_VERSION)

        const dbRow = readInstanceByName(harness.runtimePath, INSTANCE_NAME)
        const instanceRoot = path.join(
          harness.runtimePath,
          "instances",
          dbRow.shortpath
        )
        const onDisk = await readInstanceConfig(instanceRoot)
        expect(onDisk.name, "instance name in instance/config on disk").toBe(
          INSTANCE_NAME
        )
        expect(
          onDisk.mcVersion,
          "instance Minecraft version in instance/config on disk"
        ).toBe(MC_VERSION)
      })

      await test.step("assertion 2: the setting", async () => {
        const page = current!.page
        await page.click(byTestId(TEST_IDS.navbarSettings))
        const toggleInput = page
          .locator(byTestId(TEST_IDS.settingsReducedMotionToggle))
          .locator('input[type="checkbox"]')
        await expect(
          toggleInput,
          "reducedMotion switch after restart"
        ).toBeChecked()

        const onDisk = readAppConfiguration(harness.runtimePath)
        expect(
          onDisk.reducedMotion,
          "AppConfiguration.reducedMotion column after restart"
        ).toBe(true)

        await goToLibrary(page)
      })

      const modsDir = resolveModsDir(harness.runtimePath, INSTANCE_NAME)

      // The launcher rebuilds everything this step sees (file, size, enabled
      // state, Modrinth project) from the jar on every start: a local scan
      // refills `ModFileCache` and `ModMetadata`, and a background lookup
      // refills `ModrinthModCache`. So this checks that the rebuild still runs
      // after a restart, not that a database row survived.
      await test.step("assertion 3: the installed mod, still enabled", async () => {
        const mods = await openInstanceAddons(current!.page, INSTANCE_NAME)
        const found = mods.find((m) => m.filename === installedMod!.filename)
        expect(
          found,
          `instance.getInstanceMods after restart has no entry for Fabric ` +
            `API (got ${JSON.stringify(mods)})`
        ).toBeTruthy()

        expect(
          found!.modrinthProjectId,
          "Fabric API's Modrinth project association after restart"
        ).toBe(FABRIC_API_PROJECT_ID)

        // Compared with the values captured before the restart.
        expect(
          found!.enabled,
          "Fabric API enabled per the app's own UI/API"
        ).toBe(true)

        const diskInstalled = await verifyModInstalled(modsDir, {
          filename: installedMod!.filename,
          expectedSize: installedMod!.fileSize,
          expectedSha1: installedMod!.sha1 ?? undefined
        })
        expect(
          diskInstalled.ok,
          `Fabric API disk verification after restart: ${diskInstalled.problems.join("; ")}`
        ).toBe(true)

        const diskEnabled = await verifyModEnabled(
          modsDir,
          installedMod!.filename,
          true
        )
        expect(
          diskEnabled.ok,
          `Fabric API disk enabled-state after restart: ${diskEnabled.problems.join("; ")}`
        ).toBe(true)
      })

      await test.step("assertion 4: the disabled mod, still disabled", async () => {
        const mods = await openInstanceAddons(current!.page, INSTANCE_NAME)
        // Found by the filename from before the restart.
        const found = mods.find((m) => m.filename === disabledMod!.filename)
        expect(
          found,
          `instance.getInstanceMods after restart has no entry for Mod ` +
            `Menu (got ${JSON.stringify(mods)})`
        ).toBeTruthy()

        const diskResult = await verifyModEnabled(
          modsDir,
          disabledMod!.filename,
          false
        )

        // Disabling renames the file, then writes the row, and a scan runs at
        // startup, so both channels are checked and compared.
        const uiSaysDisabled = found!.enabled === false
        const diskSaysDisabled = diskResult.ok

        if (uiSaysDisabled !== diskSaysDisabled) {
          throw new Error(
            `assertion 4: UI and disk disagree on Mod Menu's enabled state ` +
              `after restart: UI (instance.getInstanceMods) reports ` +
              `enabled=${found!.enabled}, disk reports ` +
              `${diskSaysDisabled ? "disabled" : "not disabled"} ` +
              `(${diskResult.problems.join("; ") || "no problems"}). The ` +
              "launcher rebuilds mod state from the jar on every start; see " +
              '"Mod state in the database is a cache" in README.md.'
          )
        }

        expect(
          found!.enabled,
          "Mod Menu enabled per the app's own UI/API"
        ).toBe(false)
        expect(
          diskResult.ok,
          `Mod Menu disk enabled-state after restart: ${diskResult.problems.join("; ")}`
        ).toBe(true)
      })

      expect(current.pageErrors, {
        message:
          "an uncaught renderer exception happened after the restart, " +
          "during the very reconciliation/re-hydration path this test exists " +
          "to exercise"
      }).toEqual([])
      bodyDone = true
    } finally {
      if (current) {
        await attachCoreLogOnFailure(
          testInfo,
          harness.runtimePath,
          !bodyDone
        ).catch(() => {})
        await current.app.close().catch(() => {})
      }
      await stopHarness(harness)
    }
  })
})
