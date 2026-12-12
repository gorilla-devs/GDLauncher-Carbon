/**
 * A Forge instance whose processor outputs were wiped by Cache Cleanup runs
 * the processors again on Play. Only Play skips `deep_check`, so only Play
 * depends on the missing-output check. Must sort after `dbRecovery`.
 */

import { expect, test } from "@playwright/test"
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
  clickPlay,
  createInstanceViaUi,
  holdStop,
  waitForInstallComplete
} from "./helpers/instances.js"
import {
  listPartialVersionInfoIds,
  readPartialVersionInfo
} from "./helpers/versionCache.js"
import { requiredLibraryPaths } from "./helpers/processorOutputs.js"
import {
  verifyLibrariesAbsent,
  verifyLibrariesPresent
} from "./helpers/installVerify.js"
import { runCacheCleanup } from "./helpers/cacheCleanup.js"
import { reportCleanupFailure, withCleanup } from "./helpers/cleanup.js"

const INSTANCE_NAME = "gdl-e2e-processor-repair"

/** Forge and NeoForge are the only loaders with install processors. Forge
 *  1.20.1 installs cleanly and its build list stays put, where the newest
 *  NeoForge moves. */
const MC_VERSION = "1.20.1"
const LOADER = "forge"

/** The repairing launch downloads the whole asset index and library set again
 *  from live CDNs before the processors run. */
const REGEN_TIMEOUT = 600_000

/** A killed game is a real JVM closing a real window, so this is generous. */
const GAME_STOP_TIMEOUT = 60_000

async function goToLibrary(page: Page): Promise<void> {
  await page.click(byTestId(TEST_IDS.navbarLogo))
  await expect(page.locator(byTestId(TEST_IDS.libraryRoot))).toBeVisible()
}

test.describe("processor output repair", () => {
  // eslint-disable-next-line no-empty-pattern
  test("regenerates wiped processor libraries on the next launch", async ({}, testInfo) => {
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
    /** The core's stdout, so cleanup can wait on GAME_CLOSED rather than on a
     *  UI state that races it. */
    let stdout: string[] = []
    // Counted, not searched for: the install already ends with a GAME_CLOSED,
    // so only a new one means the game ended.
    const closedCount = () => stdout.join("").split("GAME_CLOSED").length
    /** `closedCount()` just before Play; unset until the test clicks it. */
    let closedBeforeLaunch: number | undefined

    await withCleanup(
      async () => {
        current = await launchApp(launchOpts)
        const page = current.page
        stdout = current.stdout
        await completeLogin(page, harness)
        await dismissStartupModals(page)

        let paths: string[] = []

        await test.step("install a Forge instance", async () => {
          // The app's default build: this spec checks a repair, and
          // `loaderInstall.spec.ts` covers the version matrix.
          await createInstanceViaUi(page, {
            name: INSTANCE_NAME,
            version: MC_VERSION,
            loader: LOADER
          })
          await waitForInstallComplete(page, INSTANCE_NAME)

          // This runtime path has one Forge install, so one `forge-`
          // cache row must exist.
          const forgeIds = listPartialVersionInfoIds(
            harness.runtimePath,
            `${LOADER}-`
          )
          expect(
            forgeIds,
            "expected exactly one cached Forge build on a runtime path with " +
              "exactly one Forge instance"
          ).toHaveLength(1)
          const loaderVersion = forgeIds[0].slice(`${LOADER}-`.length)

          const cached = readPartialVersionInfo(
            harness.runtimePath,
            forgeIds[0]
          )
          const required = requiredLibraryPaths(
            cached.processors ?? [],
            cached.data
          )
          // An empty list would make every check below pass on nothing.
          expect(
            required.length,
            `expected forge-${loaderVersion} to declare at least one client ` +
              "processor artifact — derived zero. Either this build genuinely " +
              "stopped declaring any (a real finding), or requiredLibraryPaths " +
              "mis-derived the set (check processorOutputsGolden.test.ts)."
          ).toBeGreaterThan(0)
          paths = required.map((r) => r.relativePath)

          const present = await verifyLibrariesPresent(
            harness.runtimePath,
            paths
          )
          if (!present.ok) {
            throw new Error(
              `processor-generated libraries missing straight after installing ` +
                `forge-${loaderVersion}, before this test wiped anything:\n` +
                present.problems.map((p) => `  - ${p}`).join("\n")
            )
          }
        })

        await test.step("wipe the Minecraft cache", async () => {
          // `gdlauncher: false`: that scope wipes database tables, this
          // instance's row included.
          await runCacheCleanup(page, { gdlauncher: false, minecraft: true })

          // Otherwise the final check could pass on files the cleanup never
          // touched.
          const absent = await verifyLibrariesAbsent(harness.runtimePath, paths)
          if (!absent.ok) {
            throw new Error(
              "the minecraft cache cleanup did not delete the processor-" +
                "generated libraries, so the regeneration assertion that " +
                "follows would prove nothing:\n" +
                absent.problems.map((p) => `  - ${p}`).join("\n")
            )
          }
        })

        await test.step("launch, and assert the libraries are rebuilt", async () => {
          await goToLibrary(page)
          closedBeforeLaunch = closedCount()
          await clickPlay(page, INSTANCE_NAME)

          await expect
            .poll(
              async () =>
                (await verifyLibrariesPresent(harness.runtimePath, paths)).ok,
              {
                timeout: REGEN_TIMEOUT,
                message:
                  "processor-generated libraries were not rebuilt after " +
                  "launching an instance whose cache had been wiped. This is " +
                  "the regression this spec exists to catch: run/minecraft.rs " +
                  "must re-run the processors when missing_files() is " +
                  "non-empty, even though deep_check is false on the launch " +
                  "path."
              }
            )
            .toBe(true)
        })
      },
      async (alreadyFailed) => {
        if (current) {
          try {
            // The launch starts a real JVM, which must be stopped. While the
            // instance runs, the tile's play control kills it; on a stopped
            // instance the same control would start a new game, so click only
            // while it still runs.
            const stillRunning =
              closedBeforeLaunch !== undefined &&
              closedCount() <= closedBeforeLaunch
            if (stillRunning) {
              const tile = current.page.locator(byInstanceName(INSTANCE_NAME))
              const before = closedCount()
              await holdStop(tile)

              await expect
                .poll(() => closedCount(), {
                  timeout: GAME_STOP_TIMEOUT,
                  message:
                    "the launched instance never reported a new GAME_CLOSED " +
                    "after its stop control was clicked — a Minecraft " +
                    "process may have been left running"
                })
                .toBeGreaterThan(before)
            }

            // No delete: `stopHarness` removes this spec's whole runtime path.
          } catch (cleanupError) {
            reportCleanupFailure(
              cleanupError,
              alreadyFailed,
              `cleanup for "${INSTANCE_NAME}" also failed:`
            )
          }
          await attachCoreLogOnFailure(
            testInfo,
            harness.runtimePath,
            alreadyFailed
          )
          await current.app.close()
        }
        await stopHarness(harness)
      }
    )
  })
})
