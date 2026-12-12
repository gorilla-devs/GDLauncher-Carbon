import fs from "node:fs"
import path from "node:path"
import { expect, test } from "./fixtures/index.js"
import { attachCoreLogOnFailure } from "./fixtures/electronApp.js"
import { byTestId, TEST_IDS } from "./helpers/selectors.js"
import { ensureLibraryInteractive } from "./helpers/instances.js"
import { ADDON_FIXTURES, addonDir } from "./helpers/addonFixtures.js"
import { readInstanceByName } from "./helpers/versionCache.js"
import {
  INSTALL_TIMEOUT,
  installModIntoInstance,
  openAddonPage,
  openInstanceAddons,
  searchForMod,
  type InstalledMod
} from "./helpers/mods.js"

/**
 * How long the addon list gets to catch up with a file already on disk. A
 * world's completion is a disk poll, and the periodic local mod caching pass
 * that adds the DB row can run seconds later. Other addon types wait on the
 * button, which already reads that list, so the first poll passes for them.
 */
const RECONCILIATION_WAIT = 30_000

/**
 * True for an in-flight download (`carbon_net` writes `<file>.__gdl_part~`
 * and renames it when done). Excluded from every diff so a mid-download poll
 * never counts as a finished addon.
 */
const isPartFile = (name: string) => name.endsWith(".__gdl_part~")

/** How long the `ShaderLoaderSetup` wizard's intro step gets to appear after
 *  the install click (an `instance.checkShaderRequirements` round trip). */
const SHADER_WIZARD_OPEN_TIMEOUT = 5_000

/**
 * Each non-mod addon type installs into its own folder, reads back with its
 * type, and leaves `mods/` empty (the fallback for an unrecognised type).
 */
test.describe("addon placement", () => {
  test.describe.configure({ mode: "serial" })

  // `installedInstance` is shared with every mod spec this worker runs; the
  // same hook as `modInstall.spec.ts` leaves the library usable.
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

  for (const fixture of ADDON_FIXTURES) {
    const title = `installs a ${fixture.platform} ${fixture.addonType} into its own folder`

    test(title, async ({ installedInstance }) => {
      const { page, harness, instanceName } = installedInstance
      const { shortpath } = readInstanceByName(
        harness.runtimePath,
        instanceName
      )

      // Addon folders live under the instance's `instance/` data folder
      // (`InstancePath::get_data_path`).
      const instanceRoot = path.join(
        harness.runtimePath,
        "instances",
        shortpath
      )
      const instanceDataPath = path.join(instanceRoot, "instance")

      const targetDir = addonDir(instanceDataPath, fixture.addonType)
      const before = fs.existsSync(targetDir) ? fs.readdirSync(targetDir) : []
      const modsDir = path.join(instanceDataPath, "mods")
      const modsBefore = fs.existsSync(modsDir) ? fs.readdirSync(modsDir) : []

      await openInstanceAddons(page, instanceName)
      await searchForMod(page, {
        query: fixture.query,
        platform: fixture.platform,
        searchType: fixture.searchType
      })
      await openAddonPage(page, fixture.projectId)

      // Shader cancel, run once. `installedInstance` has no shader loader, so
      // the wizard always opens. Driven directly (not through
      // `installModIntoInstance`, which clicks "Continue anyway") to press
      // Cancel, which shows the "shader install cancelled" toast and installs
      // nothing.
      if (
        fixture.platform === "curseforge" &&
        fixture.addonType === "shaders"
      ) {
        const installButton = page.locator(
          byTestId(TEST_IDS.addonInstallButton)
        )
        await installButton.click()

        // Wait for the wizard before looking for Cancel; "Continue anyway" is
        // the step's one link with a test id.
        await expect(
          page.locator(byTestId(TEST_IDS.shaderLoaderContinueAnyway)),
          {
            message:
              "shader-cancel leg: the ShaderLoaderSetup wizard never opened " +
              `after clicking install for "${fixture.query}" on a loaderless ` +
              "instance — checkShaderRequirements may have reported LoaderPresent"
          }
        ).toBeVisible({ timeout: SHADER_WIZARD_OPEN_TIMEOUT })

        // Cancel has no test id; it is a `<button>` named "Cancel" inside
        // `#overlay`, the portal every modal mounts into.
        await page
          .locator("#overlay")
          .getByRole("button", { name: "Cancel" })
          .click()

        // Each toast is an `[data-somoto-toast]` `<li role="status">` with the
        // message in `[data-title]`. Matched by text, so another toast on
        // screen cannot make this pass.
        await expect(
          page
            .locator("[data-somoto-toast]")
            .filter({ hasText: "Shader install cancelled" }),
          {
            message:
              'shader-cancel leg: no toast containing "Shader install ' +
              'cancelled" appeared after clicking Cancel on the wizard'
          }
        ).toBeVisible({ timeout: 5_000 })

        await expect(installButton, {
          message:
            'shader-cancel leg: the install button reported "Downloaded" ' +
            "after the wizard was cancelled — cancelling must never install " +
            "anything"
        }).not.toHaveText(/downloaded/i)
      }

      // The button never reports a world finishing, so poll the target folder
      // instead. CurseForge extracts a world's `.zip` into this folder and
      // deletes the archive afterwards, so wait for the settled end state: at
      // least one new entry that is neither a `.__gdl_part~` nor a `.zip`, and
      // no new `.zip` left over. The folder and the archive coexist during
      // extraction.
      const waitForCompletion =
        fixture.addonType === "worlds"
          ? async () => {
              await expect
                .poll(
                  () => {
                    if (!fs.existsSync(targetDir)) return false
                    const added = fs
                      .readdirSync(targetDir)
                      .filter((f) => !before.includes(f) && !isPartFile(f))
                    return (
                      added.some((f) => !f.toLowerCase().endsWith(".zip")) &&
                      !added.some((f) => f.toLowerCase().endsWith(".zip"))
                    )
                  },
                  {
                    timeout: INSTALL_TIMEOUT,
                    message:
                      `installModIntoInstance: ${targetDir} never settled on ` +
                      `a fully-processed entry for the ${fixture.platform} ` +
                      "world install — a leftover `.zip` beside the extracted " +
                      "directory means post_process never deleted it"
                  }
                )
                .toBe(true)
            }
          : undefined

      await installModIntoInstance(page, {
        instanceName,
        waitForCompletion,
        // Worlds only: the disk poll says nothing about the button, so check
        // that it shows the loading state.
        assertLoadingVisible: fixture.addonType === "worlds"
      })

      const after = fs.existsSync(targetDir) ? fs.readdirSync(targetDir) : []
      const added = after.filter((f) => !before.includes(f) && !isPartFile(f))

      expect(added, {
        message:
          `${fixture.addonType} from ${fixture.platform} produced no new entry ` +
          `in ${targetDir} — check AddonType::get_folder_path`
      }).not.toHaveLength(0)

      const modsAfter = fs.existsSync(modsDir) ? fs.readdirSync(modsDir) : []
      expect(modsAfter, {
        message:
          `installing a ${fixture.addonType} added a file to mods/ — an ` +
          "addon type fell through to AddonType::Mods"
      }).toEqual(modsBefore)

      let installed: InstalledMod | undefined
      await expect
        .poll(
          async () => {
            const listed = await openInstanceAddons(page, instanceName)
            installed = listed.find((m) => added.includes(m.filename))
            return installed !== undefined
          },
          {
            timeout: RECONCILIATION_WAIT,
            message: `the app's own list never reported ${added.join(", ")}`
          }
        )
        .toBe(true)
      expect(installed!.addonType).toBe(fixture.addonType)
    })
  }
})
