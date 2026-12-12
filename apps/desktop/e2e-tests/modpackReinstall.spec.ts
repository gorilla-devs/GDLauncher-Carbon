import { isPidAlive } from "./helpers/processes.js"
import { rpcRoute } from "./helpers/operationObserver.js"
import {
  runRunningRepairCheck,
  runningRepairGameCheck
} from "./helpers/repairRefusal.js"
import {
  captureRunningRepairProtection,
  verifyRunningRepairProtection
} from "./helpers/runningRepairProtection.js"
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
  deleteInstanceViaUi,
  ensureLibraryInteractive,
  holdStop,
  STOP_TIMEOUT
} from "./helpers/instances.js"
import { readInstanceByName } from "./helpers/versionCache.js"
import { classifyPackinfo, packinfoDataPath } from "./helpers/packinfo.js"
import { readInstallAudit } from "./helpers/installAudit.js"
import { snapshotTree } from "./helpers/instanceTree.js"
import {
  fetchMrpackIndex,
  installModpackVersion,
  openInstance,
  repairModpack
} from "./helpers/modpacks.js"
import {
  MODPACK_MR_QUERY,
  MODPACK_MR_SLUG,
  MODPACK_MR_V_MID
} from "./helpers/modpackFixtures.js"
import { reportCleanupFailure, withCleanup } from "./helpers/cleanup.js"

/**
 * Repair from the instance menu restores a deleted pack file and a damaged
 * one, and is refused while the game runs, even for a request sent past the
 * disabled Confirm.
 */

test.describe("modpack reinstall", () => {
  test("reinstalling restores a deleted pack file and repairs a damaged one", async ({
    authenticatedApp
  }, testInfo) => {
    const { page, harness } = authenticatedApp
    let name: string | undefined
    await withCleanup(
      async () => {
        const index = await fetchMrpackIndex(MODPACK_MR_V_MID)
        name = await installModpackVersion(
          page,
          MODPACK_MR_QUERY,
          "modrinth",
          MODPACK_MR_V_MID
        )
        const { shortpath } = readInstanceByName(harness.runtimePath, name)
        const root = path.join(harness.runtimePath, "instances", shortpath)
        const data = path.join(root, "instance")

        // All three keys are pristine overrides.
        const status = await classifyPackinfo(root)
        const overridePaths = new Set(index.overrides)
        const overrideCandidates = status.pristine.filter((k) =>
          overridePaths.has(k.slice(1))
        )
        const deletedKey = overrideCandidates[0]
        const corruptKey = overrideCandidates[1]
        const editKey = overrideCandidates[2]
        for (const [label, key] of [
          ["a first pristine override to delete", deletedKey],
          ["a second pristine override to truncate", corruptKey],
          ["a third pristine override to edit", editKey]
        ] as const) {
          expect(
            key,
            `no pristine pack override was available as ${label} in ` +
              `"${MODPACK_MR_SLUG}" — the remarkably fixture's shape must ` +
              "have changed; re-measure it"
          ).toBeDefined()
        }

        const deletedDeclared = index.overrideFiles.find(
          (f) => f.path === deletedKey.slice(1)
        )
        expect(
          deletedDeclared,
          `"${deletedKey}" is in classifyPackinfo's pristine list and in ` +
            `${MODPACK_MR_V_MID}'s own declared overrides, but ` +
            "parseMrpackIndex's overrideFiles has no entry for it"
        ).toBeDefined()

        const before = await snapshotTree(data)

        // Delete one pristine override, truncate a second, and edit a third.
        await fs.promises.rm(packinfoDataPath(root, deletedKey))
        await fs.promises.writeFile(packinfoDataPath(root, corruptKey), "")
        const editedBody = "e2e-reinstall-edit\n"
        await fs.promises.writeFile(packinfoDataPath(root, editKey), editedBody)

        await repairModpack(page, name)

        const after = await snapshotTree(data)
        const audit = await readInstallAudit(root)
        expect(audit, "reinstall wrote no install audit").not.toBeNull()

        // Deleted -> restored: the same bytes as before and as the pack
        // declares, and recorded as created. The audit uses packinfo paths
        // (leading slash), so `deletedKey` is compared as it is.
        expect(
          after.get(deletedKey.slice(1))?.sha256,
          "reinstall did not restore a pack file the user had deleted"
        ).toBe(before.get(deletedKey.slice(1))?.sha256)
        expect(
          after.get(deletedKey.slice(1))?.sha256,
          "the restored file's bytes do not match the pack's own declared content"
        ).toBe(deletedDeclared!.sha256)
        expect(
          audit!.created,
          `audit did not record creating ${deletedKey}`
        ).toContain(deletedKey)
        expect(
          audit!.skipped.some((s) => s.file === deletedKey),
          `${deletedKey} was restored by the plan, so it must not also appear ` +
            "in the skipped section — repair decides each path exactly once, " +
            "unlike the old two-independent-passes pipeline"
        ).toBe(false)

        // Truncated -> repaired: the same bytes as the original, and recorded
        // as replaced, not skipped.
        expect(
          after.get(corruptKey.slice(1))?.size,
          "reinstall did not repair a truncated pack file"
        ).toBeGreaterThan(0)
        expect(
          after.get(corruptKey.slice(1))?.sha256,
          "the repaired file's bytes do not match its own pristine original"
        ).toBe(before.get(corruptKey.slice(1))?.sha256)
        expect(
          audit!.replaced,
          `audit did not record repairing ${corruptKey}`
        ).toContain(corruptKey)

        // Edited config -> reset to the pack's own bytes, not preserved.
        const editedFileNow = await fs.promises.readFile(
          packinfoDataPath(root, editKey),
          "utf8"
        )
        expect(
          editedFileNow,
          "reinstall left the user's edit in place instead of repairing it"
        ).not.toBe(editedBody)
        expect(
          after.get(editKey.slice(1))?.sha256,
          "the reset file's bytes do not match its own pristine original"
        ).toBe(before.get(editKey.slice(1))?.sha256)
        expect(
          audit!.replaced,
          `audit did not record repairing ${editKey}`
        ).toContain(editKey)
      },
      async (alreadyFailed) => {
        await attachCoreLogOnFailure(
          testInfo,
          harness.runtimePath,
          alreadyFailed
        )
        if (name) {
          try {
            await page
              .locator(byTestId(TEST_IDS.navbarLogo))
              .click({ timeout: 5_000 })
              .catch(() => {})
            await deleteInstanceViaUi(page, name)
          } catch (cleanupError) {
            reportCleanupFailure(
              cleanupError,
              alreadyFailed,
              'cleanup for "reinstalling restores a deleted pack file and ' +
                'repairs a damaged one" also failed:'
            )
          }
        }
        await ensureLibraryInteractive(page)
      }
    )
  })

  // eslint-disable-next-line no-empty-pattern
  test("reinstalling is refused while the game is running", async ({}, testInfo) => {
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
    let root: string | undefined
    /** `GAME_CLOSED` count just before Play, so `finally` can tell a running
     *  game from a stopped one. */
    let closedBeforeLaunch = 0

    // Counted, not searched for: the modpack install already ends with a
    // GAME_CLOSED.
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
        root = path.join(harness.runtimePath, "instances", shortpath)

        const tile = page.locator(byInstanceName(name))
        closedBeforeLaunch = closedCount()
        await clickPlayAndAwaitLaunched(page, name, { stdout })

        await expect(
          tile,
          "the instance never reached the running state after GAME_LAUNCHED"
        ).toHaveAttribute("data-instance-state", "running")

        // Drive the menu directly: `repairModpack` waits for the install to
        // finish, which must not happen when the repair is refused.
        await openInstance(page, name)
        await page.click(byTestId(TEST_IDS.instanceMenuTrigger))
        const entry = page.locator(byTestId(TEST_IDS.instanceMenuRepair))
        await expect(
          entry,
          `the repair menu entry was disabled for "${name}" — the instance ` +
            "has no modpack association"
        ).toBeEnabled()
        // The dialog polls the pending-setup status; its request carries the
        // core address and token the direct repair below reuses.
        const statusPoll = page.waitForRequest(
          (request) => rpcRoute(request.url()) === "instance.getPendingSetup",
          { timeout: 30_000 }
        )
        await entry.click()
        const status = await statusPoll

        // The dialog says Repair waits for the game and offers nothing to
        // confirm.
        await expect(
          page.locator(byTestId(TEST_IDS.repairBusy)),
          "the Repair dialog did not say it waits while the game runs"
        ).toBeVisible({ timeout: 30_000 })
        const confirm = page.locator(byTestId(TEST_IDS.repairModpackConfirm))
        await expect(
          confirm,
          "Repair could be confirmed while the game was running"
        ).toBeDisabled()
        const gamePid = Number(
          fs
            .readFileSync(path.join(root, ".gdl_instance.pid"), "utf8")
            .split("\n")[0]
            .trim()
        )
        expect(
          Number.isInteger(gamePid) && gamePid > 0,
          "owned instance game PID"
        ).toBe(true)
        const beforeRefusal = await captureRunningRepairProtection(root)
        // The core refuses a repair sent anyway, as a stale dialog or a second
        // window could send it.
        const instance = readInstanceByName(harness.runtimePath, name).id
        const repairUrl = new URL(status.url())
        repairUrl.pathname = "/rspc/instance.repairModpack"
        repairUrl.search = ""
        const token = (await status.allHeaders())["x-api-token"]
        await runRunningRepairCheck(
          page,
          instance,
          runningRepairGameCheck(page, name, gamePid, isPidAlive),
          async () => {
            await page.evaluate(
              async ({ url, token, input }) => {
                await fetch(url, {
                  method: "POST",
                  headers: {
                    "Content-Type": "application/json",
                    ...(token ? { "x-api-token": token } : {})
                  },
                  body: JSON.stringify(input)
                })
              },
              {
                url: repairUrl.toString(),
                token,
                input: {
                  instance,
                  re_enable_disabled: false,
                  expected_pending: null
                }
              }
            )
          },
          async () => {
            await expect(confirm).toBeDisabled()
            await verifyRunningRepairProtection(root!, beforeRefusal)
          }
        )
        // Back in the library, the game is still running. The dialog stayed
        // open on the instance page: close it the way ensureLibraryInteractive
        // does, then leave the page.
        await page
          .locator(byTestId(TEST_IDS.modalClose))
          .last()
          .dispatchEvent("click")
        await expect(page.locator("#overlay")).toBeHidden()
        await page.click(byTestId(TEST_IDS.navbarLogo))
        await ensureLibraryInteractive(page)
        await expect(
          page.locator(byInstanceName(name)),
          "reinstall was not refused while the instance was running — it " +
            "left the running state"
        ).toHaveAttribute("data-instance-state", "running")
      },
      async (alreadyFailed) => {
        if (current) {
          try {
            // Stop only what still runs: on a game that already ended, Play
            // would start a new one.
            if (name && closedCount() <= closedBeforeLaunch) {
              const tile = current.page.locator(byInstanceName(name))
              await holdStop(tile, { timeout: 5_000 })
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
        // Also kills any leftover game process, in case the stop above never
        // ran.
        await stopHarness(harness)
      }
    )
  })
})
