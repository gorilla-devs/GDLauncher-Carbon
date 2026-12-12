/**
 * A running game outlives the launcher and keeps its pidfile for the next
 * start; servers stop with the launcher. Must sort after `dbRecovery`, whose
 * process cleanup kills other apps.
 */

import fs from "node:fs"
import path from "node:path"
import { expect, test } from "@playwright/test"
import type { ElectronApplication, Page } from "playwright"
import {
  attachCoreLogOnFailure,
  electronProcess,
  isCoreModulePresent,
  launchApp,
  quitLauncherMidGame,
  type LaunchOptions
} from "./fixtures/electronApp.js"
import { startHarness, stopHarness } from "./fixtures/mockIdp.js"
import { completeLogin, dismissStartupModals } from "./fixtures/login.js"
import {
  clickPlayAndAwaitLaunched,
  createInstanceViaUi,
  waitForInstallComplete
} from "./helpers/instances.js"
import { readInstanceByName } from "./helpers/versionCache.js"
import { attachGameLogOnFailure, skipWithoutOpenGL } from "./helpers/gameLog.js"
import {
  isPidAlive,
  killProcessTree,
  pidBelongsToRun
} from "./helpers/processes.js"

const INSTANCE_NAME = "gdl-e2e-survives-close"
const MC_VERSION = "1.20.1"
const LOADER = "forge"

/** `PID_FILE_NAME` in `managers/instance/mod.rs`. It sits at the instance root,
 *  so a repair that wipes the data folder keeps it. */
const PID_FILE_NAME = ".gdl_instance.pid"

/**
 * Whether the game is alive with its own command line. Stronger than
 * `isPidAlive`, which also succeeds on a zombie left by a kill.
 *
 * Matched on the runtime path, which is in the game's arguments whichever JRE
 * runs it (CI runners have system JREs, so `managed_javas` may not exist).
 */
function gameIsRunning(runtimePath: string, pid: number): boolean {
  return pidBelongsToRun(pid, runtimePath)
}

test.describe("running game outlives the launcher", () => {
  // eslint-disable-next-line no-empty-pattern
  test("keeps the game running after the launcher is closed", async ({}, testInfo) => {
    skipWithoutOpenGL()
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
      stdout: string[]
    } | null = null
    let gamePid: number | undefined
    /** The instance's folder, for the game's own log on a failure. */
    let shortpath: string | undefined

    let bodyDone = false
    try {
      current = await launchApp(launchOpts)
      const page = current.page
      const stdout = current.stdout
      await completeLogin(page, harness)
      await dismissStartupModals(page)

      await test.step("install a Forge instance", async () => {
        await createInstanceViaUi(page, {
          name: INSTANCE_NAME,
          version: MC_VERSION,
          loader: LOADER
        })
        await waitForInstallComplete(page, INSTANCE_NAME)
      })

      const row = readInstanceByName(harness.runtimePath, INSTANCE_NAME)
      shortpath = row.shortpath
      const pidFile = path.join(
        harness.runtimePath,
        "instances",
        row.shortpath,
        PID_FILE_NAME
      )

      await test.step("launch the game", async () => {
        await clickPlayAndAwaitLaunched(page, INSTANCE_NAME, {
          stdout,
          message: "the core never reported GAME_LAUNCHED after Play"
        })

        await expect
          .poll(() => fs.existsSync(pidFile), {
            timeout: 30_000,
            message: `no pid file appeared at ${pidFile} after launching`
          })
          .toBe(true)
      })

      // The first line of the pidfile is the pid.
      gamePid = Number(fs.readFileSync(pidFile, "utf8").split("\n")[0].trim())
      expect(
        Number.isInteger(gamePid) && gamePid > 0,
        `pid file did not contain a usable pid (read ${JSON.stringify(gamePid)})`
      ).toBe(true)
      expect(
        gameIsRunning(harness.runtimePath, gamePid),
        "the pid file's process is not a live JVM from this runtime path — " +
          "there is nothing here whose survival could be measured"
      ).toBe(true)

      await test.step("close the launcher the way a user does", async () => {
        const quitting = current!
        // Cleared before the quit so teardown doesn't call `app.close()` on an
        // app that is already quitting, which hangs.
        current = null
        await quitLauncherMidGame(quitting)
      })

      expect(
        gameIsRunning(harness.runtimePath, gamePid),
        "the game was killed when the launcher closed — a running game is " +
          "the user's session and must outlive the launcher"
      ).toBe(true)

      expect(
        fs.existsSync(pidFile),
        "the pid file was removed when the launcher closed — the next " +
          "startup needs it to find and adopt this process"
      ).toBe(true)
      bodyDone = true
    } finally {
      await attachCoreLogOnFailure(testInfo, harness.runtimePath, !bodyDone)
      await attachGameLogOnFailure(
        testInfo,
        harness.runtimePath,
        shortpath,
        !bodyDone
      )
      if (current) {
        // `app.close()` never returns while the app still owns a running
        // game, and bounding it alone leaves a launcher the next spec trips on.
        const electronPid = electronProcess(current.app).pid
        await Promise.race([
          current.app.close().catch(() => {}),
          new Promise((resolve) => setTimeout(resolve, 15_000))
        ])
        if (electronPid !== undefined && isPidAlive(electronPid)) {
          killProcessTree(electronPid)
        }
      }
      // The game survives the launcher, so kill it here by pid; `stopHarness`
      // also sweeps it.
      if (gamePid !== undefined && isPidAlive(gamePid)) {
        try {
          process.kill(gamePid, "SIGKILL")
        } catch {
          // Already gone between the check and here.
        }
      }
      await stopHarness(harness)
    }
  })
})
