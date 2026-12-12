import fs from "node:fs"
import path from "node:path"
import { expect, test } from "./fixtures/index.js"
import type { ElectronApplication, Page } from "playwright"
import {
  attachCoreLogOnFailure,
  isCoreModulePresent,
  launchApp,
  type LaunchOptions
} from "./fixtures/electronApp.js"
import { startHarness, stopHarness } from "./fixtures/mockIdp.js"
import { completeLogin, dismissStartupModals } from "./fixtures/login.js"
import { byInstanceName, byTestId, TEST_IDS } from "./helpers/selectors.js"
import {
  clickPlayAndAwaitLaunched,
  holdStop,
  STOP_TIMEOUT
} from "./helpers/instances.js"
import { readInstanceByName } from "./helpers/versionCache.js"
import { readInstanceConfig } from "./helpers/instanceConfig.js"
import {
  installModpackVersion,
  openInstanceSettings,
  pickModpackVersionAndConfirm
} from "./helpers/modpacks.js"
import {
  MODPACK_MR_QUERY,
  MODPACK_MR_V_MID,
  MODPACK_MR_V_NEW
} from "./helpers/modpackFixtures.js"
import { reportCleanupFailure, withCleanup } from "./helpers/cleanup.js"

/**
 * A modpack version change started while the game runs is refused with an
 * inline error and leaves no `.setup/` for a later launch to apply.
 */

/** How long `.setup/` may take to be absent after a launch. */
const SETUP_SWEEP_TIMEOUT = 120_000

/** How long to wait before checking that something did not happen (a pending
 *  file written, the version re-pinned). */
const SECOND_ATTEMPT_SETTLE = 3_000

/** Navigates to the instance's Settings tab and opens the version modal. */
async function openVersionModal(
  page: Page,
  instanceName: string
): Promise<void> {
  await openInstanceSettings(page, instanceName)
  await page.click(byTestId(TEST_IDS.instanceSettingsChangeVersion))
}

/** Closes the open modal with its Cancel link, which has no test id. */
async function cancelVersionModal(page: Page): Promise<void> {
  await page
    .getByRole("button", { name: "Cancel", exact: true })
    .last()
    .click({ timeout: 15_000 })
  await page.click(byTestId(TEST_IDS.navbarLogo))
  await expect(page.locator(byTestId(TEST_IDS.libraryRoot))).toBeVisible()
}

test.describe("modpack change version guard", () => {
  // eslint-disable-next-line no-empty-pattern
  test("a version change started mid-game is refused, not deferred", async ({}, testInfo) => {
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
      stdout: string[]
    } | null = null
    let stdout: string[] = []
    let name: string | undefined
    /** `GAME_CLOSED` count just before Play, so cleanup can tell whether the
     *  game still runs. */
    let closedBeforeLaunch = 0

    // Counted: the install itself also logs a GAME_CLOSED.
    const closedCount = () => stdout.join("").split("GAME_CLOSED").length

    await withCleanup(
      async () => {
        current = await launchApp(launchOpts)
        const page = current.page
        stdout = current.stdout
        await completeLogin(page, harness)
        await dismissStartupModals(page)

        name = await installModpackVersion(
          page,
          MODPACK_MR_QUERY,
          "modrinth",
          MODPACK_MR_V_MID
        )
        const { shortpath } = readInstanceByName(harness.runtimePath, name)
        const root = path.join(harness.runtimePath, "instances", shortpath)
        const setupDir = path.join(root, ".setup")
        const pendingFile = path.join(setupDir, "change-pack-version.json")

        expect(
          fs.existsSync(setupDir),
          "the install left `.setup/` behind, so this test cannot tell a leak " +
            "from leftover install state"
        ).toBe(false)

        const tile = page.locator(byInstanceName(name))
        closedBeforeLaunch = closedCount()
        await clickPlayAndAwaitLaunched(page, name, { stdout })
        await expect(
          tile,
          "the instance never reached the running state after GAME_LAUNCHED"
        ).toHaveAttribute("data-instance-state", "running")

        // Not `changeModpackVersion`: it waits for an install that must not happen.
        await openVersionModal(page, name)
        await pickModpackVersionAndConfirm(page, MODPACK_MR_V_NEW)

        // The guard refuses before touching .setup, so nothing may appear on disk.
        await page.waitForTimeout(SECOND_ATTEMPT_SETTLE)
        expect(
          fs.existsSync(pendingFile),
          "change_modpack wrote change-pack-version.json while the instance was " +
            "running — the LaunchState guard regressed"
        ).toBe(false)

        // The game must still be running. Read from the core's output: the
        // modal is still open, so there is no tile on screen.
        expect(
          closedCount(),
          "the game stopped after a mid-game version change — change_modpack's " +
            "LaunchState guard did not hold"
        ).toBe(closedBeforeLaunch)

        // The refusal shows as an inline error in the still-open modal.
        const firstErrorLocator = page.locator(
          byTestId("modpack-version-update-error")
        )
        await expect(
          firstErrorLocator,
          "a refused version change surfaced no inline error in the modal"
        ).toBeVisible({ timeout: 15_000 })

        // The error shows the parsed message (`extractErrorDisplay`), not the
        // raw rspc error with its backtrace (`::poll` frames).
        await expect(
          firstErrorLocator,
          "the inline error did not contain the backend's refusal message"
        ).toContainText("Cannot change the modpack version")
        await expect(
          firstErrorLocator,
          "the inline error rendered a raw backtrace frame instead of the " +
            "parsed display message"
        ).not.toContainText("::poll")

        expect(page.url()).toMatch(/#\/library\/\d+/)

        // A second attempt is refused the same way. Confirm is clicked in the
        // open modal: reopening the version select can fail when ad banners
        // push it out of the viewport.
        await page.click(byTestId(TEST_IDS.modpackVersionUpdateConfirm))
        await expect(
          page.locator(byTestId("modpack-version-update-error")),
          "a second refused version change surfaced no inline error in the modal"
        ).toBeVisible({ timeout: 15_000 })
        expect(
          fs.existsSync(pendingFile),
          "the second change_modpack call wrote change-pack-version.json " +
            "while the instance was running — the LaunchState guard regressed"
        ).toBe(false)

        // Close the still-open modal and get back to the library grid before
        // touching any tile.
        await cancelVersionModal(page)

        // Stop the game.
        await holdStop(tile)
        await expect
          .poll(() => closedCount(), {
            timeout: STOP_TIMEOUT,
            message: "the game never stopped after the play/stop toggle"
          })
          .toBeGreaterThan(closedBeforeLaunch)

        const beforeRelaunch = await readInstanceConfig(root)
        expect(
          beforeRelaunch.modpack?.modrinthVersionId,
          "the instance was repinned even though every change_modpack call " +
            "while it was running was refused"
        ).toBe(MODPACK_MR_V_MID)

        // A refused change must not apply itself on a later normal launch.
        closedBeforeLaunch = closedCount()
        await clickPlayAndAwaitLaunched(page, name, {
          stdout,
          message:
            "the core never reported GAME_LAUNCHED after the second Play click"
        })

        await page.waitForTimeout(SECOND_ATTEMPT_SETTLE)
        expect(
          (await readInstanceConfig(root)).modpack?.modrinthVersionId,
          "the instance's pinned version moved off MID after a launch that had " +
            "nothing pending — a refused change is re-applying itself from " +
            "somewhere"
        ).toBe(MODPACK_MR_V_MID)

        // Nothing pending is left for a later launch.
        await expect
          .poll(() => fs.existsSync(pendingFile), {
            timeout: SETUP_SWEEP_TIMEOUT,
            message:
              "change-pack-version.json survived the launch that consumed it — " +
              "`.setup/` is never swept, so this change would re-apply on every " +
              "subsequent launch"
          })
          .toBe(false)
      },
      async (alreadyFailed) => {
        if (current) {
          try {
            // Only stop a game that still runs; clicking the toggle on a
            // stopped game would launch it again.
            if (name && closedCount() <= closedBeforeLaunch) {
              // Close the modal and go back to the library first: there is no
              // tile to stop on the Settings route, and `app.close()` hangs
              // while the game runs.
              await current.page
                .getByRole("button", { name: "Cancel", exact: true })
                .last()
                .click({ timeout: 5_000 })
                .catch(() => {})
              await current.page
                .locator(byTestId(TEST_IDS.navbarLogo))
                .click({ timeout: 5_000 })
                .catch(() => {})

              const tile = current.page.locator(byInstanceName(name))
              await holdStop(tile, { timeout: 10_000 })
              await expect
                .poll(() => closedCount(), { timeout: STOP_TIMEOUT })
                .toBeGreaterThan(closedBeforeLaunch)
            }
          } catch (cleanupError) {
            reportCleanupFailure(
              cleanupError,
              alreadyFailed,
              "cleanup: stopping the game also failed:"
            )
          }
          await attachCoreLogOnFailure(
            testInfo,
            harness.runtimePath,
            alreadyFailed
          )
          await current.app.close()
        }
        // Also kills any game process left behind.
        await stopHarness(harness)
      }
    )
  })
})
