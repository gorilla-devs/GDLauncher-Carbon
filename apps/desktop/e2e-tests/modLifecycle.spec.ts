import type { Page } from "@playwright/test"
import { test } from "./fixtures/index.js"
import { attachCoreLogOnFailure } from "./fixtures/electronApp.js"
import { byTestId, TEST_IDS } from "./helpers/selectors.js"
import { ensureLibraryInteractive } from "./helpers/instances.js"
import {
  cleanupInstalledMod,
  deleteModViaUi,
  installAddonVersion,
  installModIntoInstance,
  openAddonPage,
  openAddonVersions,
  openInstanceAddons,
  pickOlderVersion,
  searchForMod,
  toggleModEnabled,
  updateModViaRow,
  waitForModUpdateAvailable,
  type InstalledMod
} from "./helpers/mods.js"
import {
  listModFiles,
  verifyModEnabled,
  verifyModInstalled
} from "./helpers/modVerify.js"
import { withCleanup } from "./helpers/cleanup.js"

/**
 * Disable, enable, delete and update of an installed mod, each checked on
 * disk rather than through the database's `enabled` column.
 */
test.describe("mod lifecycle", () => {
  // The worker-scoped fixture gets no per-test `TestInfo`; `afterEach` gets both.
  test.afterEach(async ({ installedInstance }, testInfo) => {
    await attachCoreLogOnFailure(
      testInfo,
      installedInstance.harness.runtimePath
    )
    await installedInstance.page
      .locator(byTestId(TEST_IDS.navbarLogo))
      .click({ timeout: 5_000 })
      .catch(() => {})
    await ensureLibraryInteractive(installedInstance.page)
  })

  const FABRIC_API_PROJECT_ID = "P7dR8mSH"
  const matchesFabricApi = (mod: InstalledMod) =>
    mod.modrinthProjectId === FABRIC_API_PROJECT_ID

  /**
   * Installs the latest Fabric API build from the add-on page and returns the
   * app's record for it.
   */
  async function installFabricApi(
    page: Page,
    instanceName: string
  ): Promise<InstalledMod> {
    await openInstanceAddons(page, instanceName)
    await searchForMod(page, { platform: "modrinth", query: "fabric api" })
    await openAddonPage(page, FABRIC_API_PROJECT_ID)
    await installModIntoInstance(page, { instanceName })

    const mods = await openInstanceAddons(page, instanceName)
    const installed = mods.find(matchesFabricApi)
    if (!installed) {
      throw new Error(
        "installFabricApi: instance.getInstanceMods has no entry matching " +
          `project ${FABRIC_API_PROJECT_ID} on modrinth after install ` +
          `(got ${JSON.stringify(mods)})`
      )
    }
    return installed
  }

  async function cleanupFabricApi(
    page: Page,
    instanceName: string,
    modsDir: string
  ): Promise<void> {
    await cleanupInstalledMod(
      page,
      instanceName,
      modsDir,
      matchesFabricApi,
      "cleanupFabricApi"
    )
  }

  test("disables an installed mod", async ({ installedInstance }) => {
    const { page, instanceName, modsDir } = installedInstance

    await withCleanup(
      async () => {
        const installed = await installFabricApi(page, instanceName)

        await toggleModEnabled(page, installed.filename, false)

        // Checked on disk, not by the switch's state.
        const result = await verifyModEnabled(
          modsDir,
          installed.filename,
          false
        )
        if (!result.ok) {
          throw new Error(
            `"disables an installed mod": disk verification failed:\n` +
              result.problems.map((p) => `  - ${p}`).join("\n")
          )
        }
      },
      async () => {
        await cleanupFabricApi(page, instanceName, modsDir)
      },
      'cleanup for "disables an installed mod" also failed:'
    )
  })

  test("enables a disabled mod", async ({ installedInstance }) => {
    const { page, instanceName, modsDir } = installedInstance

    await withCleanup(
      async () => {
        const installed = await installFabricApi(page, instanceName)

        // Disable first, checked on disk, so the enable check means something.
        await toggleModEnabled(page, installed.filename, false)
        const setupResult = await verifyModEnabled(
          modsDir,
          installed.filename,
          false
        )
        if (!setupResult.ok) {
          throw new Error(
            `"enables a disabled mod": setup (disabling) failed verification:\n` +
              setupResult.problems.map((p) => `  - ${p}`).join("\n")
          )
        }

        await toggleModEnabled(page, installed.filename, true)

        const result = await verifyModEnabled(modsDir, installed.filename, true)
        if (!result.ok) {
          throw new Error(
            `"enables a disabled mod": disk verification failed:\n` +
              result.problems.map((p) => `  - ${p}`).join("\n")
          )
        }
      },
      async () => {
        await cleanupFabricApi(page, instanceName, modsDir)
      },
      'cleanup for "enables a disabled mod" also failed:'
    )
  })

  test("deletes an installed mod", async ({ installedInstance }) => {
    const { page, instanceName, modsDir } = installedInstance

    await withCleanup(
      async () => {
        const installed = await installFabricApi(page, instanceName)

        await deleteModViaUi(page, installed.filename)

        // A failing `verifyModInstalled` doesn't prove absence, so list the folder.
        const remaining = await listModFiles(modsDir)
        if (remaining.includes(installed.filename)) {
          throw new Error(
            `"deletes an installed mod": "${installed.filename}" is still ` +
              `present in ${modsDir} after deleteModViaUi (found: ` +
              `${JSON.stringify(remaining)})`
          )
        }
      },
      // Only matters when the body failed before or during the delete.
      async () => {
        await cleanupFabricApi(page, instanceName, modsDir)
      },
      'cleanup for "deletes an installed mod" also failed:'
    )
  })

  /**
   * Installs an older build from the Versions tab (see `pickOlderVersion`),
   * then updates it from the mod's row.
   */
  test("updates an installed mod to a newer version", async ({
    installedInstance
  }) => {
    const { page, instanceName, modsDir } = installedInstance

    await withCleanup(
      async () => {
        await openInstanceAddons(page, instanceName)
        await searchForMod(page, { platform: "modrinth", query: "fabric api" })
        await openAddonPage(page, FABRIC_API_PROJECT_ID)

        const versions = await openAddonVersions(page)
        const older = pickOlderVersion(versions)
        await installAddonVersion(page, older)

        const mods = await openInstanceAddons(page, instanceName)
        const installed = mods.find(matchesFabricApi)
        if (!installed) {
          throw new Error(
            '"updates an installed mod to a newer version": ' +
              "instance.getInstanceMods has no entry matching project " +
              `${FABRIC_API_PROJECT_ID} on modrinth after installing the ` +
              `deliberately-older build (fileId ${older.fileId})`
          )
        }

        // The older build must be on disk before the update.
        const installedResult = await verifyModInstalled(modsDir, {
          filename: installed.filename,
          expectedSize: installed.fileSize,
          expectedSha1: installed.sha1 ?? undefined
        })
        if (!installedResult.ok) {
          throw new Error(
            '"updates an installed mod to a newer version": older-build disk ' +
              "verification failed:\n" +
              installedResult.problems.map((p) => `  - ${p}`).join("\n")
          )
        }

        // Throws if no update shows up; the real checks are on disk below.
        await waitForModUpdateAvailable(page, instanceName, matchesFabricApi)

        // Returns only once the file name changed; the disk checks follow.
        const updated = await updateModViaRow(page, instanceName, {
          oldFilename: installed.filename,
          matches: matchesFabricApi
        })

        const updatedResult = await verifyModInstalled(modsDir, {
          filename: updated.filename,
          expectedSize: updated.fileSize,
          expectedSha1: updated.sha1 ?? undefined
        })
        if (!updatedResult.ok) {
          throw new Error(
            '"updates an installed mod to a newer version": updated-build ' +
              "disk verification failed:\n" +
              updatedResult.problems.map((p) => `  - ${p}`).join("\n")
          )
        }

        // The installer deletes the replaced file once the new one lands.
        const remaining = await listModFiles(modsDir)
        if (remaining.includes(installed.filename)) {
          throw new Error(
            '"updates an installed mod to a newer version": the pre-update ' +
              `file "${installed.filename}" is still present in ${modsDir} ` +
              `after updating to "${updated.filename}" (found: ` +
              `${JSON.stringify(remaining)})`
          )
        }
      },
      async () => {
        await cleanupFabricApi(page, instanceName, modsDir)
      },
      'cleanup for "updates an installed mod to a newer version" also failed:'
    )
  })
})
