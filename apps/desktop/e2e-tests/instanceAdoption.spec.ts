import {
  adoptionOwner,
  cleanupAdoption,
  leaveOwnedGameRunning,
  type AdoptionOwner
} from "./helpers/adoptionOwnership.js"
import { withCleanup } from "./helpers/cleanup.js"
/**
 * A launcher reopened over a still-running game adopts it: Running, Stop
 * works, and the instance goes Inactive when the game exits on its own.
 * Must sort after `dbRecovery`, whose process cleanup kills other apps.
 */

import fs from "node:fs"
import path from "node:path"
import { expect, test } from "@playwright/test"
import type { ElectronApplication, Page } from "playwright"
import {
  attachCoreLogOnFailure,
  isCoreModulePresent,
  closeAppAndCore,
  launchApp,
  quitLauncherMidGame,
  type LaunchOptions
} from "./fixtures/electronApp.js"
import { startHarness, stopHarness, type Harness } from "./fixtures/mockIdp.js"
import { completeLogin, dismissStartupModals } from "./fixtures/login.js"
import { byInstanceName, byTestId, TEST_IDS } from "./helpers/selectors.js"
import {
  clickPlayAndAwaitLaunched,
  createInstanceViaUi,
  holdStop,
  waitForInstallComplete
} from "./helpers/instances.js"
import { readInstanceByName } from "./helpers/versionCache.js"
import { readInstanceConfig } from "./helpers/instanceConfig.js"
import { isPidAlive, killGameProcesses } from "./helpers/processes.js"

const MC_VERSION = "1.20.1"
const LOADER = "forge"

/** `PID_FILE_NAME` in `managers/instance/mod.rs`. */
const PID_FILE_NAME = ".gdl_instance.pid"

/** `ADOPTED_POLL_INTERVAL` is 5s; this leaves room for a launcher that has
 *  just started up. */
const RELEASE_TIMEOUT = 60_000

interface RunningApp {
  app: ElectronApplication
  page: Page
  stdout: string[]
}

/**
 * Installs a Forge instance, plays it, and quits the launcher while the game
 * runs. Returns the game's pid and its pidfile path, read before the quit.
 */
async function leaveAGameRunning(
  harness: Harness,
  launchOpts: LaunchOptions,
  instanceName: string,
  owner: AdoptionOwner<RunningApp>
): Promise<{ gamePid: number; pidFile: string }> {
  return leaveOwnedGameRunning(owner, {
    launch: () => launchApp(launchOpts),
    prepareAndPlay: async (current) => {
      await completeLogin(current.page, harness)
      await dismissStartupModals(current.page)

      await createInstanceViaUi(current.page, {
        name: instanceName,
        version: MC_VERSION,
        loader: LOADER
      })
      await waitForInstallComplete(current.page, instanceName)

      const row = readInstanceByName(harness.runtimePath, instanceName)
      const pidFile = path.join(
        harness.runtimePath,
        "instances",
        row.shortpath,
        PID_FILE_NAME
      )

      await clickPlayAndAwaitLaunched(current.page, instanceName, {
        stdout: current.stdout,
        message: "the core never reported GAME_LAUNCHED after Play"
      })

      await expect
        .poll(() => fs.existsSync(pidFile), {
          timeout: 30_000,
          message: `no pid file appeared at ${pidFile} after launching`
        })
        .toBe(true)

      // The first line is the pid; later lines hold start-time data.
      const gamePid = Number(
        fs.readFileSync(pidFile, "utf8").split("\n")[0].trim()
      )
      expect(
        Number.isInteger(gamePid) && gamePid > 0,
        `pid file did not contain a usable pid (read ${JSON.stringify(gamePid)})`
      ).toBe(true)

      return { gamePid, pidFile }
    },
    quit: quitLauncherMidGame,
    verifySurvival: async ({ gamePid }) => {
      expect(
        isPidAlive(gamePid),
        "the game did not survive the launcher closing"
      ).toBe(true)
    }
  })
}

test.describe("adopting a running game across a launcher restart", () => {
  // eslint-disable-next-line no-empty-pattern
  test("shows it running, explains the missing log, and stops it", async ({}, testInfo) => {
    expect(isCoreModulePresent()).toBeTruthy()

    const instanceName = "gdl-e2e-adoption"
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

    const owner = adoptionOwner<RunningApp>()
    let reopened: RunningApp | null = null
    let gamePid: number | undefined

    await withCleanup(
      async () => {
        const left = await leaveAGameRunning(
          harness,
          launchOpts,
          instanceName,
          owner
        )
        gamePid = left.gamePid

        // Same runtime path, so the same instances directory and the same
        // pidfile the previous session wrote.
        reopened = await launchApp(launchOpts)
        owner.reopened = reopened
        owner.reopenedExited = false
        const page = reopened.page
        // No `completeLogin`: the account is kept with the runtime path, so the
        // sign-in screen never shows.
        await dismissStartupModals(page)

        const tile = page.locator(byInstanceName(instanceName))

        await test.step("the instance reads running", async () => {
          // The play control shows in either state, so check the state attribute.
          await expect(
            tile,
            "the reopened launcher did not adopt the running game — it reads " +
              "Inactive, so the JVM is alive but unreachable from the UI and a " +
              "second Play would launch the same instance twice"
          ).toHaveAttribute("data-instance-state", "running")
        })

        await test.step("the log tab explains why there is no live log", async () => {
          await tile.click()
          await page.getByRole("tab", { name: /logs/i }).click()

          await expect(
            page.locator(byTestId(TEST_IDS.instanceAdoptedNoLiveLog)),
            "the Log tab showed no notice for an adopted session — an empty log " +
              "view reads as a log that failed to load rather than one that " +
              "cannot exist"
          ).toBeVisible()
        })

        // Playtime the previous session recorded before it was cut off
        // (normally zero).
        const instanceRoot = path.dirname(left.pidFile)
        const playtimeBeforeStop = (await readInstanceConfig(instanceRoot))
          .secondsPlayed

        await test.step("stop ends the process and clears the pidfile", async () => {
          await page.locator(byTestId(TEST_IDS.navbarLogo)).click()
          await holdStop(tile)

          await expect
            .poll(() => isPidAlive(gamePid!), {
              timeout: 60_000,
              message:
                "Stop did not end the adopted game — with no kill channel, the " +
                "pid is the only way to reach it"
            })
            .toBe(false)

          await expect
            .poll(() => fs.existsSync(left.pidFile), {
              timeout: 30_000,
              message:
                "the pidfile outlived the process it records, so the next " +
                "startup would try to adopt a pid that is gone"
            })
            .toBe(false)

          await expect(tile).toHaveAttribute("data-instance-state", "inactive")
        })

        await test.step("the adopted session's playtime is banked", async () => {
          // Stop records the adopted session's last interval; the poller drops
          // it when it finds the process already gone.
          await expect
            .poll(
              async () =>
                (await readInstanceConfig(instanceRoot)).secondsPlayed,
              {
                timeout: 30_000,
                message:
                  "no playtime was recorded for the adopted session — nothing " +
                  "banks it but the adoption poller and Stop, so the time a " +
                  "user spends playing after closing the launcher is lost"
              }
            )
            .toBeGreaterThan(playtimeBeforeStop)
        })
      },
      (alreadyFailed) =>
        cleanupAdoption(owner, alreadyFailed, {
          logs: () =>
            attachCoreLogOnFailure(
              testInfo,
              harness.runtimePath,
              alreadyFailed
            ),
          reapGames: async () => {
            killGameProcesses(harness.runtimePath)
          },
          close: (current) => closeAppAndCore(current.app, { strict: true }),
          stop: (preserveRuntime) =>
            stopHarness(harness, undefined, { preserveRuntime })
        })
    )
  })

  // eslint-disable-next-line no-empty-pattern
  test("returns it to inactive once the game exits on its own", async ({}, testInfo) => {
    expect(isCoreModulePresent()).toBeTruthy()

    const instanceName = "gdl-e2e-adoption-release"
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

    const owner = adoptionOwner<RunningApp>()
    let reopened: RunningApp | null = null
    let gamePid: number | undefined

    await withCleanup(
      async () => {
        const left = await leaveAGameRunning(
          harness,
          launchOpts,
          instanceName,
          owner
        )
        gamePid = left.gamePid

        reopened = await launchApp(launchOpts)
        owner.reopened = reopened
        owner.reopenedExited = false
        const page = reopened.page
        // Already signed in on the same runtime path.
        await dismissStartupModals(page)

        const tile = page.locator(byInstanceName(instanceName))
        await expect(tile).toHaveAttribute("data-instance-state", "running")

        // Stands in for the user quitting Minecraft: the launcher only sees the
        // process disappear.
        process.kill(gamePid, "SIGKILL")

        await expect
          .poll(() => tile.getAttribute("data-instance-state"), {
            timeout: RELEASE_TIMEOUT,
            message:
              "the instance stayed Running after its game exited — nothing " +
              "waits on an adopted process, so without the liveness poll it " +
              "reads Running until the launcher is restarted"
          })
          .toBe("inactive")

        await expect
          .poll(() => fs.existsSync(left.pidFile), {
            timeout: 30_000,
            message: "the pidfile outlived the process it records"
          })
          .toBe(false)
      },
      (alreadyFailed) =>
        cleanupAdoption(owner, alreadyFailed, {
          logs: () =>
            attachCoreLogOnFailure(
              testInfo,
              harness.runtimePath,
              alreadyFailed
            ),
          reapGames: async () => {
            killGameProcesses(harness.runtimePath)
          },
          close: (current) => closeAppAndCore(current.app, { strict: true }),
          stop: (preserveRuntime) =>
            stopHarness(harness, undefined, { preserveRuntime })
        })
    )
  })
})
