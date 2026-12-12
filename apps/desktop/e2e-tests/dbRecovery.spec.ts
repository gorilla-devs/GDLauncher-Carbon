/**
 * The database recovery screens, end to end: plant a damaged or newer
 * `gdl_conf.db` with `helpers/dbSeed.ts`, launch the packaged app on it, and
 * check the core's `_STATUS_:<EVENT>` line and the recovery screen shown.
 *
 * The status is read from `window.getCoreModule()`: the core starts before
 * Playwright can attach to stdout, and a fast-failing core exits before then.
 *
 * What each seeded state shows (seed and event share one name):
 *
 * - `DB_CORRUPT`: the fatal screen, no Restore, Restart as a link.
 * - `BACKWARDS_MIGRATION`: the newer-database screen. Check for updates
 *   first, no Restart, no Restore.
 * - `DB_DIVERGED`: the fatal screen, no Restore, no Restart. Check for
 *   updates first.
 * - `DB_DOWNGRADE_FAILED`: the fatal screen, no Restore, no Restart. Check
 *   for updates first.
 * - `DB_DOWNGRADED`: no recovery screen; it boots normally.
 * - `DB_MIGRATION_FAILED`: the fatal screen, no Restore, Restart GDLauncher
 *   first.
 *
 * "Restore the copy" shows only when the refusal line names a usable backup
 * (`|<path>|<taken at, ms>`); the seeds leave none. Restart and reset relaunch
 * the app outside Playwright, so those tests stop the new process themselves.
 */

import fs from "node:fs"
import { DatabaseSync } from "node:sqlite"
import { execSync } from "node:child_process"
import path from "node:path"
import {
  captureRelaunchAttempt,
  stopRelaunchedMain,
  waitForRelaunchMain,
  type RelaunchAttempt
} from "./helpers/recoveryRelaunch.js"
import { expect, test } from "@playwright/test"
import type { ElectronApplication, Page } from "playwright"
import {
  attachCoreLogOnFailure,
  closeAppAndCore,
  getBinaryPath,
  getCoreModulePath,
  isCoreModulePresent,
  launchApp,
  type LaunchOptions
} from "./fixtures/electronApp.js"
import { startHarness, stopHarness, type Harness } from "./fixtures/mockIdp.js"
import { completeLogin, dismissStartupModals } from "./fixtures/login.js"
import {
  addNewerMigrationWithoutUndo,
  LAST_OPENER_KEY,
  migrationCount,
  seedDatabase,
  stepBackOneMigration,
  type SeedState
} from "./helpers/dbSeed.js"
import {
  BACKUPS,
  DATABASE,
  RESTORED_MARKER
} from "../packages/main/utils/databaseFiles"
import { RESTORE_NOTE } from "../packages/preload/recoveryCases"
import { backupDate } from "../packages/preload/restoreButton"
import { byTestId, TEST_IDS } from "./helpers/selectors.js"
import {
  describeLauncherProcesses,
  isPidAlive,
  pidRuntimePathMatches
} from "./helpers/processes.js"

interface Launched {
  app: ElectronApplication
  page: Page
  pageErrors: Error[]
  stdout: string[]
}

interface CoreModuleLog {
  type: "info" | "error"
  message: string
}

interface CoreModuleResult {
  type: "success" | "error" | "backwardsMigration"
  logs?: CoreModuleLog[]
  backup?: { path: string; takenAt: number }
  port?: string
  apiToken?: string
}

/**
 * Reads `window.getCoreModule()`, the result `main.tsx` picks the screen
 * from. It resolves an already settled promise, so a late call loses
 * nothing; it is bounded in case the core never finished starting.
 */
async function getCoreModuleResult(
  page: Page,
  timeoutMs = 90_000
): Promise<CoreModuleResult> {
  return Promise.race([
    page.evaluate(() => window.getCoreModule()) as Promise<CoreModuleResult>,
    new Promise<CoreModuleResult>((_, reject) =>
      setTimeout(
        () =>
          reject(
            new Error(
              `getCoreModuleResult: window.getCoreModule() did not settle within ${timeoutMs}ms`
            )
          ),
        timeoutMs
      )
    )
  ])
}

function coreModuleLogText(result: CoreModuleResult): string {
  return (result.logs ?? []).map((l) => l.message).join("\n")
}

function stdoutText(launched: Launched): string {
  return launched.stdout.join("")
}

/**
 * Polls the captured stdout for `needle`, for lines logged well after
 * startup. A manual loop rather than `expect.poll`, so the timeout error can
 * include what `stdout` held by then.
 */
async function waitForStdout(
  launched: Launched,
  needle: string,
  timeoutMs = 30_000
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (stdoutText(launched).includes(needle)) return
    if (Date.now() >= deadline) {
      throw new Error(
        `waitForStdout: ${JSON.stringify(needle)} never appeared in the captured ` +
          `stdout within ${timeoutMs}ms. Captured so far:\n${stdoutText(launched)}`
      )
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

async function launchAgainstHarness(
  harness: Harness,
  { signIn = false }: { signIn?: boolean } = {}
): Promise<Launched> {
  const opts: LaunchOptions = {
    // Only the test that signs in points the sign-in at the mock, as the
    // `authenticatedApp` fixture does.
    ...(signIn && {
      e2eAuthBase: harness.mock.url,
      e2eEntitlementKey: harness.entitlementKeyPath
    }),
    runtimePath: harness.runtimePath,
    userDataPath: harness.userDataPath,
    runId: harness.runId,
    // Points the terms fetch that runs before the database opens at the
    // mock, not the production API.
    baseApi: `${harness.mock.url}/gdl`,
    // Without this the updater reads the packaged `app-update.yml` and
    // dials whatever listens on port 9000.
    e2eUpdateFeed: `${harness.mock.url}/updates/`
  }
  return launchApp(opts)
}

/**
 * The fatal screen's four events. `restart` is false where only another
 * version can open the database; there Check for updates is the primary button.
 */
const VERSION_HEADLINE = "This version can't open your data"
const FATAL_STATES: {
  seed: SeedState
  event: string
  restart: boolean
  headline: string
}[] = [
  {
    seed: "DB_CORRUPT",
    event: "DB_CORRUPT",
    restart: true,
    headline: "The database is damaged"
  },
  {
    seed: "DB_DIVERGED",
    event: "DB_DIVERGED",
    restart: false,
    headline: VERSION_HEADLINE
  },
  {
    seed: "DB_DOWNGRADE_FAILED",
    event: "DB_DOWNGRADE_FAILED",
    restart: false,
    headline: VERSION_HEADLINE
  },
  {
    seed: "DB_MIGRATION_FAILED",
    event: "DB_MIGRATION_FAILED",
    restart: true,
    headline: "GDLauncher couldn't open its database"
  }
]

for (const { seed, event, restart, headline } of FATAL_STATES) {
  // Each test manages its own harness and app, so the fixtures are unused.
  // eslint-disable-next-line no-empty-pattern
  test(`seeding ${seed} drives the fatal recovery screen for _STATUS_:${event}`, async ({}, testInfo) => {
    expect(isCoreModulePresent()).toBeTruthy()

    const harness = await startHarness()
    let launched: Launched | undefined
    let bodyDone = false
    try {
      await seedDatabase(harness.runtimePath, seed)
      launched = await launchAgainstHarness(harness)
      const { page } = launched

      // The core's own `_STATUS_:` line.
      const coreResult = await getCoreModuleResult(page)
      expect(coreResult.type, "getCoreModule().type").toBe("error")
      expect(
        coreModuleLogText(coreResult),
        "the core's own reported startup log"
      ).toContain(`_STATUS_:${event}`)

      // The fatal screen, not the newer-database screen or a normal boot.
      const fatalScreen = page.locator(byTestId(TEST_IDS.recoveryFatalScreen))
      await expect(fatalScreen).toBeVisible({ timeout: 60_000 })
      await expect(
        page.locator(byTestId(TEST_IDS.recoveryBackwardsMigrationScreen))
      ).toHaveCount(0)
      await expect(page.locator("#recovery-headline")).toHaveText(headline)

      // The error detail names the event, so the shell parsed this one.
      await expect(
        page.locator(byTestId(TEST_IDS.recoveryErrorDetail))
      ).toContainText(`Database error: ${event}`)

      // Restart is present and usable where it can help; otherwise Check for
      // updates is the primary button. Visibility is not asserted: in a
      // snapshot build (the e2e build) a sentence stands in its place.
      const retryButton = page.locator(byTestId(TEST_IDS.recoveryRetryButton))
      if (restart) {
        await expect(retryButton).toBeVisible()
        await expect(retryButton).toBeEnabled()
      } else {
        await expect(retryButton).toHaveCount(0)
        await expect(
          page.locator("#check-updates-btn[data-primary]")
        ).toHaveCount(1)
      }

      // No seed here leaves a backup to offer, so Restore must be absent.
      await expect(
        page.locator(byTestId(TEST_IDS.recoveryRestoreSnapshotButton))
      ).toHaveCount(0)

      // Presence and enablement only; never clicked here.
      const resetButton = page.locator(byTestId(TEST_IDS.recoveryResetDbButton))
      await expect(resetButton).toBeVisible()
      await expect(resetButton).toBeEnabled()

      expect(launched.pageErrors, {
        message: "an uncaught renderer exception accompanied the fatal screen"
      }).toEqual([])
      bodyDone = true
    } finally {
      if (launched) {
        await attachCoreLogOnFailure(
          testInfo,
          harness.runtimePath,
          !bodyDone
        ).catch(() => {})
        await closeAppAndCore(launched.app)
      }
      await stopHarness(harness)
    }
  })
}

// eslint-disable-next-line no-empty-pattern
test("seeding BACKWARDS_MIGRATION drives the dedicated version-mismatch screen, not the fatal one", async ({}, testInfo) => {
  expect(isCoreModulePresent()).toBeTruthy()

  const harness = await startHarness()
  let launched: Launched | undefined
  let bodyDone = false
  try {
    await seedDatabase(harness.runtimePath, "BACKWARDS_MIGRATION")
    launched = await launchAgainstHarness(harness)
    const { page } = launched

    // `backwardsMigration` is resolved only from the exact
    // `BACKWARDS_MIGRATION` token on the status line.
    const coreResult = await getCoreModuleResult(page)
    expect(coreResult.type, "getCoreModule().type").toBe("backwardsMigration")

    // The newer-database screen.
    const backwardsScreen = page.locator(
      byTestId(TEST_IDS.recoveryBackwardsMigrationScreen)
    )
    await expect(backwardsScreen).toBeVisible({ timeout: 60_000 })
    await expect(page.locator("#recovery-headline")).toHaveText(
      VERSION_HEADLINE
    )

    // The fatal screen's container, Restart and Restore must be absent.
    await expect(
      page.locator(byTestId(TEST_IDS.recoveryFatalScreen))
    ).toHaveCount(0)
    await expect(
      page.locator(byTestId(TEST_IDS.recoveryRetryButton))
    ).toHaveCount(0)
    await expect(
      page.locator(byTestId(TEST_IDS.recoveryRestoreSnapshotButton))
    ).toHaveCount(0)

    // Presence and enablement only.
    const resetButton = page.locator(byTestId(TEST_IDS.recoveryResetDbButton))
    await expect(resetButton).toBeVisible()
    await expect(resetButton).toBeEnabled()

    expect(launched.pageErrors, {
      message:
        "an uncaught renderer exception accompanied the backwards-migration screen"
    }).toEqual([])
    bodyDone = true
  } finally {
    if (launched) {
      await attachCoreLogOnFailure(
        testInfo,
        harness.runtimePath,
        !bodyDone
      ).catch(() => {})
      await closeAppAndCore(launched.app)
    }
    await stopHarness(harness)
  }
})

// eslint-disable-next-line no-empty-pattern
test("seeding DB_DOWNGRADED is non-fatal: the core emits it and the app boots normally", async ({}, testInfo) => {
  expect(isCoreModulePresent()).toBeTruthy()

  const harness = await startHarness()
  let launched: Launched | undefined
  let bodyDone = false
  try {
    await seedDatabase(harness.runtimePath, "DB_DOWNGRADED")
    launched = await launchAgainstHarness(harness)
    const { page } = launched

    // The core still reports the event, in the `logs` `getCoreModule()`
    // carries on success.
    const coreResult = await getCoreModuleResult(page)
    expect(coreResult.type, "getCoreModule().type").toBe("success")
    expect(
      coreModuleLogText(coreResult),
      "the core's own reported startup log"
    ).toContain("_STATUS_:DB_DOWNGRADED")

    // It is informational: startup continues and, with no account in this
    // seed, the app lands on the login page.
    await expect(page.locator("#auth-flow")).toBeVisible({ timeout: 60_000 })
    await expect(
      page.locator(byTestId(TEST_IDS.recoveryFatalScreen))
    ).toHaveCount(0)
    await expect(
      page.locator(byTestId(TEST_IDS.recoveryBackwardsMigrationScreen))
    ).toHaveCount(0)

    expect(launched.pageErrors, {
      message:
        "an uncaught renderer exception happened during a downgraded-but-proceeding boot"
    }).toEqual([])
    bodyDone = true
  } finally {
    if (launched) {
      await attachCoreLogOnFailure(
        testInfo,
        harness.runtimePath,
        !bodyDone
      ).catch(() => {})
      await closeAppAndCore(launched.app)
    }
    await stopHarness(harness)
  }
})

/**
 * Every `_STATUS_:` event the core emits for a fatal or informational DB
 * outcome, plus `READY`. Written out instead of derived from `SeedState`, so
 * the negative control shares nothing with what it checks.
 */
const ALL_SEEDABLE_STATUS_EVENTS = [
  "DB_CORRUPT",
  "BACKWARDS_MIGRATION",
  "DB_DIVERGED",
  "DB_DOWNGRADE_FAILED",
  "DB_DOWNGRADED",
  "DB_MIGRATION_FAILED"
] as const

// eslint-disable-next-line no-empty-pattern
test("a healthy, unseeded first launch reports success and none of the six recovery events", async ({}, testInfo) => {
  expect(isCoreModulePresent()).toBeTruthy()

  const harness = await startHarness()
  let launched: Launched | undefined
  let bodyDone = false
  try {
    // No seed: a fresh runtime path takes the fresh-install baseline path.
    launched = await launchAgainstHarness(harness)
    const { page } = launched

    // Every check the tests above make must come back negative against a
    // healthy database, so none of them passes by construction.
    const coreResult = await getCoreModuleResult(page)
    expect(coreResult.type, "getCoreModule().type").toBe("success")
    const logText = coreModuleLogText(coreResult)
    for (const event of ALL_SEEDABLE_STATUS_EVENTS) {
      expect(
        logText,
        `a healthy boot's log unexpectedly contains _STATUS_:${event}`
      ).not.toContain(`_STATUS_:${event}`)
    }

    await expect(page.locator("#auth-flow")).toBeVisible({ timeout: 60_000 })
    await expect(
      page.locator(byTestId(TEST_IDS.recoveryFatalScreen))
    ).toHaveCount(0)
    await expect(
      page.locator(byTestId(TEST_IDS.recoveryBackwardsMigrationScreen))
    ).toHaveCount(0)

    expect(launched.pageErrors, {
      message:
        "an uncaught renderer exception happened during a genuinely healthy boot"
    }).toEqual([])
    bodyDone = true
  } finally {
    if (launched) {
      await attachCoreLogOnFailure(
        testInfo,
        harness.runtimePath,
        !bodyDone
      ).catch(() => {})
      await closeAppAndCore(launched.app)
    }
    await stopHarness(harness)
  }
})

/**
 * Pids whose command line matches `binaryPath`: `pgrep -f` on Linux/macOS,
 * `tasklist` by image name on Windows. Only a coarse cleanup list; it does
 * not prove a relaunch, which the Restart test checks with markers.
 */
function pidsForBinary(binaryPath: string): number[] {
  if (process.platform === "win32") {
    try {
      const output = execSync(
        `tasklist /FI "IMAGENAME eq ${path.basename(binaryPath)}" /FO CSV /NH`,
        { encoding: "utf8" }
      )
      // CSV rows look like: "image.exe","1234","Console","1","12,345 K"
      // `tasklist` prints a plain "INFO: No tasks..." line, not CSV, when
      // nothing matches.
      return output
        .split(/\r?\n/)
        .filter((line) => line.startsWith('"'))
        .map((line) => Number(line.split('","')[1]?.replace(/"/g, "")))
        .filter((n) => Number.isInteger(n) && n > 0)
    } catch {
      return []
    }
  }

  try {
    return execSync(`pgrep -f ${JSON.stringify(binaryPath)}`, {
      encoding: "utf8"
    })
      .split("\n")
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isInteger(n) && n > 0)
  } catch {
    // pgrep exits 1 with no output when nothing matches.
    return []
  }
}

/* `pidRuntimePathMatches` and `isPidAlive` live in `helpers/processes.js`.
   `pidsForBinary` stays here because only it has a Windows path. */

/**
 * Kills the processes `app.relaunch()` started: app or core binaries not in
 * `before` that run under this runtime path. Polls until no new pid appears
 * for a second, since Electron starts its helpers over time. Not on Windows.
 */
async function cleanupRelaunchSiblings(
  before: Set<number>,
  runtimePath: string
): Promise<void> {
  if (process.platform === "win32") return

  const deadline = Date.now() + 10_000
  // After the first match, keep polling until a second passes with no new
  // pid.
  const settleWindowMs = 1_000
  const targets = [getBinaryPath(), getCoreModulePath()]
  const found = new Set<number>()
  let lastGrowthAt = Date.now()

  while (Date.now() < deadline) {
    for (const binaryPath of targets) {
      for (const pid of pidsForBinary(binaryPath)) {
        if (!before.has(pid) && !found.has(pid)) {
          found.add(pid)
          lastGrowthAt = Date.now()
        }
      }
    }
    if (found.size > 0 && Date.now() - lastGrowthAt >= settleWindowMs) break
    await new Promise((resolve) => setTimeout(resolve, 250))
  }

  for (const pid of found) {
    // Chromium helpers come and go fast enough that some have exited by now;
    // skip them so the log only names real candidates.
    if (!isPidAlive(pid)) continue

    if (!pidRuntimePathMatches(pid, runtimePath)) {
      console.log(
        `cleanupRelaunchSiblings: leaving pid ${pid} running — its ` +
          `environment doesn't confirm it belongs to this harness's own ` +
          `runtime path (${runtimePath})`
      )
      continue
    }
    try {
      process.kill(pid, "SIGKILL")
      console.log(
        `cleanupRelaunchSiblings: killed leaked relaunch sibling pid ${pid}`
      )
    } catch {
      // Already gone.
    }
  }

  // A relaunch on a healthy database starts a core that never exits on its
  // own and can start after the settle window. It outlives the killed main,
  // so sweep the core once more, still only by this harness's runtime path.
  const coreDeadline = Date.now() + 3_000
  while (Date.now() < coreDeadline) {
    for (const pid of pidsForBinary(getCoreModulePath())) {
      if (before.has(pid) || !isPidAlive(pid)) continue
      if (!pidRuntimePathMatches(pid, runtimePath)) continue
      try {
        process.kill(pid, "SIGKILL")
        console.log(
          `cleanupRelaunchSiblings: killed relaunched core pid ${pid}`
        )
      } catch {
        // Already gone.
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
}

/**
 * Windows: stops the relaunched main with its core and helpers, which would
 * otherwise hold files in the runtime folder (EPERM in `stopHarness`). Only a
 * main the bootstrap marker ties to this test's outgoing main is stopped.
 */
async function stopRelaunchedMainOnWindows(
  attempt: RelaunchAttempt | undefined
): Promise<void> {
  if (process.platform !== "win32" || !attempt) return
  console.log(
    "stopRelaunchedMain: launcher processes before the stop:\n" +
      describeLauncherProcesses([getBinaryPath(), getCoreModulePath()])
  )
  const stopped = await stopRelaunchedMain(attempt.before)
  if (!stopped) {
    console.log(
      "stopRelaunchedMain: no live main this test relaunched was found"
    )
    return
  }
  console.log(
    `stopRelaunchedMain: ended relaunched main ${stopped.main} and its ` +
      `tree (${stopped.killed.join(", ")})` +
      (stopped.survivors.length > 0
        ? `; still running: ${stopped.survivors.join(", ")}`
        : "")
  )
}

// eslint-disable-next-line no-empty-pattern
test("clicking Restart restarts the app", async ({}, testInfo) => {
  expect(isCoreModulePresent()).toBeTruthy()

  const beforePids = new Set([
    ...pidsForBinary(getBinaryPath()),
    ...pidsForBinary(getCoreModulePath())
  ])

  const harness = await startHarness()
  let launched: Launched | undefined
  let attempt: RelaunchAttempt | undefined
  let bodyDone = false
  try {
    await seedDatabase(harness.runtimePath, "DB_CORRUPT")
    launched = await launchAgainstHarness(harness)
    const { page } = launched
    await getCoreModuleResult(page) // wait for the fatal screen's data to be ready

    const retryButton = page.locator(byTestId(TEST_IDS.recoveryRetryButton))
    await expect(retryButton).toBeVisible({ timeout: 60_000 })
    await expect(retryButton).toBeEnabled()

    // Register the outgoing exit before clicking. The pid is read from inside
    // the main: on Windows `app.process()` is the shell that starts Electron.
    const current = captureRelaunchAttempt(
      launched.app.process(),
      harness,
      await launched.app.evaluate(() => process.pid)
    )
    attempt = current

    try {
      await retryButton.click()

      // The relaunch handler logs this before killing the core and calling
      // `app.relaunch()` and `app.exit()`. It proves the click reached the
      // handler, not that the relaunch happened.
      await waitForStdout(launched, "relaunching app...")

      await waitForRelaunchMain(current)
    } finally {
      current.dispose()
    }
    bodyDone = true
  } finally {
    if (launched) {
      await attachCoreLogOnFailure(
        testInfo,
        harness.runtimePath,
        !bodyDone
      ).catch(() => {})
      await closeAppAndCore(launched.app)
    }
    await stopRelaunchedMainOnWindows(attempt)
    await cleanupRelaunchSiblings(beforePids, harness.runtimePath)
    await stopHarness(harness)
  }
})

interface ResetDialog {
  title?: string
  message: string
  detail: string
  buttons: string[]
}

/**
 * A completed reset ends on a native "Database reset" message box that names
 * the recovery folder and relaunches once the user presses its only button,
 * Restart. Playwright cannot press a native dialog, so for this app only the
 * main process's `dialog.showMessageBox` records what it was asked to show
 * and holds Restart until `pressResetDialogRestart`.
 */
async function stubResetDialog(app: ElectronApplication) {
  await app.evaluate(({ dialog }) => {
    const shown: unknown[] = []
    let press!: () => void
    const pressed = new Promise<void>((resolve) => (press = resolve))
    Object.assign(globalThis, {
      __e2eResetDialogs: shown,
      __e2ePressResetDialog: press
    })
    dialog.showMessageBox = (async (...args: unknown[]) => {
      // `(options)` or `(window, options)`.
      const options = args[args.length - 1] as Record<string, unknown>
      shown.push({
        title: options.title,
        message: options.message,
        detail: options.detail,
        buttons: options.buttons
      })
      await pressed
      return { response: 0, checkboxChecked: false }
    }) as typeof dialog.showMessageBox
  })
}

function resetDialogs(app: ElectronApplication): Promise<ResetDialog[]> {
  return app.evaluate(
    () =>
      ((globalThis as { __e2eResetDialogs?: unknown[] }).__e2eResetDialogs ??
        []) as ResetDialog[]
  )
}

/** Presses Restart just after this call returns, so the evaluate's answer
 *  arrives before the app exits. */
async function pressResetDialogRestart(app: ElectronApplication) {
  await app.evaluate(() => {
    const press = (globalThis as { __e2ePressResetDialog?: () => void })
      .__e2ePressResetDialog
    if (!press) throw new Error("the reset dialog stub is not installed")
    setTimeout(press, 100)
  })
}

// eslint-disable-next-line no-empty-pattern
test('"Reset database" deletes the database file for real, on its own throwaway runtime path', async ({}, testInfo) => {
  expect(isCoreModulePresent()).toBeTruthy()

  const beforePids = new Set([
    ...pidsForBinary(getBinaryPath()),
    ...pidsForBinary(getCoreModulePath())
  ])

  // A fresh harness gets its own temp `runtimePath`.
  const harness = await startHarness()
  let launched: Launched | undefined
  let attempt: RelaunchAttempt | undefined
  let bodyDone = false
  try {
    await seedDatabase(harness.runtimePath, "DB_CORRUPT")
    const dbPath = `${harness.runtimePath}/gdl_conf.db`
    expect(
      fs.existsSync(dbPath),
      "setup: the seeded corrupt database must exist before Reset is exercised"
    ).toBe(true)

    launched = await launchAgainstHarness(harness)
    const { page } = launched
    await getCoreModuleResult(page) // wait for the fatal screen's data to be ready

    const resetButton = page.locator(byTestId(TEST_IDS.recoveryResetDbButton))
    await expect(resetButton).toBeVisible({ timeout: 60_000 })
    await expect(resetButton).toBeEnabled()

    const seeded = fs.readFileSync(dbPath)
    await stubResetDialog(launched.app)

    // The first click only asks, in place of the case: nothing is reset
    // until the confirming button is pressed, and that one ignores a click
    // that follows at once.
    const confirmButton = page.locator(
      byTestId(TEST_IDS.recoveryResetDbConfirmButton)
    )
    await expect(confirmButton).toBeHidden()
    await resetButton.click()
    await expect(confirmButton).toBeVisible()
    await expect(resetButton).toBeHidden()
    expect(await resetDialogs(launched.app)).toEqual([])
    expect(fs.readFileSync(dbPath).equals(seeded)).toBe(true)
    await page.waitForTimeout(700)
    await confirmButton.click()

    // The reset stops the core, copies every database file into a recovery
    // folder, removes them and only then asks for this dialog, so the dialog
    // proves the reset completed.
    await expect
      .poll(async () => (await resetDialogs(launched!.app)).length, {
        timeout: 30_000
      })
      .toBe(1)
    const [shown] = await resetDialogs(launched.app)
    expect(shown.title).toBe("Database reset")
    expect(shown.buttons).toEqual(["Restart"])
    const recoveryPath = /^Recovery files: (.+)$/m.exec(shown.detail)?.[1]
    expect(recoveryPath, "the dialog names the recovery folder").toBeTruthy()

    // The seeded file is gone, and the folder the dialog names keeps it byte
    // for byte. The dialog gives the real path, which differs from the
    // harness's on macOS (`/var` -> `/private/var`) and Windows (`RUNNER~1`),
    // so both are resolved first.
    expect(fs.existsSync(dbPath)).toBe(false)
    expect(fs.realpathSync.native(path.dirname(recoveryPath!))).toBe(
      fs.realpathSync.native(harness.runtimePath)
    )
    expect(
      fs.readFileSync(path.join(recoveryPath!, "gdl_conf.db")).equals(seeded),
      "the recovery folder keeps the database exactly as it was"
    ).toBe(true)

    // Pressing Restart relaunches, as in the Restart test.
    const current = captureRelaunchAttempt(
      launched.app.process(),
      harness,
      await launched.app.evaluate(() => process.pid)
    )
    attempt = current
    try {
      await pressResetDialogRestart(launched.app)
      await waitForRelaunchMain(current)
    } finally {
      current.dispose()
    }
    bodyDone = true
  } finally {
    if (launched) {
      await attachCoreLogOnFailure(
        testInfo,
        harness.runtimePath,
        !bodyDone
      ).catch(() => {})
      await closeAppAndCore(launched.app)
    }
    await stopRelaunchedMainOnWindows(attempt)
    await cleanupRelaunchSiblings(beforePids, harness.runtimePath)
    await stopHarness(harness)
  }
})

/** What a test reads back from a database file, with the handle closed again
 *  before it returns: Windows keeps an open file locked. */
interface DatabaseFacts {
  userVersion: number
  lastOpener: string | undefined
  accounts: string[]
  appConfigurations: number
}

function readDatabase(file: string): DatabaseFacts {
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    const opener = db
      .prepare("SELECT value FROM FrontendPreference WHERE key = ?")
      .get(LAST_OPENER_KEY) as { value: string } | undefined
    return {
      userVersion: Number(
        (db.prepare("PRAGMA user_version").get() as { user_version: number })
          .user_version
      ),
      lastOpener: opener?.value,
      accounts: (
        db.prepare("SELECT uuid FROM Account ORDER BY uuid").all() as {
          uuid: string
        }[]
      ).map((row) => row.uuid),
      appConfigurations: Number(
        (
          db.prepare("SELECT COUNT(*) AS n FROM AppConfiguration").get() as {
            n: number
          }
        ).n
      )
    }
  } finally {
    db.close()
  }
}

/** `backup.rs`'s `Channel::of_version`: the channel a version belongs to. */
function channelOf(version: string): string {
  if (version.includes("snapshot")) return "snapshot"
  if (version.includes("alpha")) return "alpha"
  if (version.includes("beta")) return "beta"
  return "stable"
}

/** When a backup was taken, in ms, as `slim_copy.rs`'s `taken_at` reads it:
 *  seconds since the start of 2020 (UTC) in the header's `application_id`. */
function backupTakenAt(file: string): number {
  const seconds = fs.readFileSync(file).readUInt32BE(68)
  return seconds === 0 ? 0 : (1_577_836_800 + seconds) * 1000
}

function restoreOriginals(runtimePath: string): string[] {
  return fs
    .readdirSync(runtimePath)
    .filter((name) => name.startsWith("gdl_conf.restore-originals-"))
}

// eslint-disable-next-line no-empty-pattern
test("the copy the core takes before an update is offered once a newer build leaves the database unreadable, and Restore brings it back", async ({}, testInfo) => {
  expect(isCoreModulePresent()).toBeTruthy()

  const beforePids = new Set([
    ...pidsForBinary(getBinaryPath()),
    ...pidsForBinary(getCoreModulePath())
  ])

  const harness = await startHarness()
  const { runtimePath } = harness
  const dbPath = path.join(runtimePath, DATABASE)
  const markerPath = path.join(runtimePath, RESTORED_MARKER)
  const count = migrationCount()
  let launched: Launched | undefined
  let attempt: RelaunchAttempt | undefined
  let bodyDone = false
  let siblingsSwept = false
  const close = async () => {
    const current = launched
    launched = undefined
    if (current) await closeAppAndCore(current.app, { strict: true })
  }
  try {
    // A first start creates the database in this build's format, signed in.
    launched = await launchAgainstHarness(harness, { signIn: true })
    await completeLogin(launched.page, harness)
    await dismissStartupModals(launched.page)
    await close()

    const created = readDatabase(dbPath)
    expect(created.userVersion).toBe(count)
    expect(created.accounts).toHaveLength(1)
    const thisBuild = created.lastOpener
    expect(thisBuild, "the first start records this build").toMatch(
      new RegExp(`^[^|]+\\|${count}$`)
    )
    const version = thisBuild!.split("|")[0]
    const channel = channelOf(version)
    const backupName = `gdl_conf.backup-${channel}.db`
    expect(BACKUPS).toContain(backupName)
    const backupPath = path.join(runtimePath, backupName)
    expect(fs.existsSync(backupPath), "a new database needs no copy").toBe(
      false
    )

    // As a build one migration older of the same channel would leave it, so
    // the next start is a real update and the backup is named after it.
    const olderBuild = `0.0.1${channel === "stable" ? "" : `-${channel}.1`}|${count - 1}`
    stepBackOneMigration(runtimePath, olderBuild)
    expect(readDatabase(dbPath).userVersion).toBe(count - 1)

    // The update: the core copies the database, then migrates it.
    launched = await launchAgainstHarness(harness, { signIn: true })
    const updated = await getCoreModuleResult(launched.page)
    expect(updated.type, "getCoreModule().type").toBe("success")
    expect(coreModuleLogText(updated)).toContain("_STATUS_:UpdatingData")
    await expect(
      launched.page.locator(byTestId(TEST_IDS.libraryRoot))
    ).toBeVisible({ timeout: 60_000 })
    await close()

    expect(fs.existsSync(backupPath), `${backupName} is written`).toBe(true)
    const backup = readDatabase(backupPath)
    expect(backup.userVersion, "the copy is of the older format").toBe(
      count - 1
    )
    expect(backup.lastOpener).toBe(olderBuild)
    expect(backup.accounts).toEqual(created.accounts)
    expect(backup.appConfigurations).toBe(1)
    const takenAt = backupTakenAt(backupPath)
    expect(takenAt, "the copy says when it was taken").toBeGreaterThan(0)
    const migrated = readDatabase(dbPath)
    expect(migrated.userVersion).toBe(count)
    expect(migrated.lastOpener).toBe(thisBuild)

    // A newer build's breaking change, with no undo script for this build.
    addNewerMigrationWithoutUndo(runtimePath)
    const refused = fs.readFileSync(dbPath)
    const backupBytes = fs.readFileSync(backupPath)

    launched = await launchAgainstHarness(harness, { signIn: true })
    const { page } = launched
    const refusal = await getCoreModuleResult(page)
    expect(refusal.type, "getCoreModule().type").toBe("error")
    expect(coreModuleLogText(refusal)).toContain(
      "_STATUS_:DB_DOWNGRADE_FAILED|"
    )
    expect(refusal.backup?.takenAt).toBe(takenAt)
    expect(fs.realpathSync.native(refusal.backup!.path)).toBe(
      fs.realpathSync.native(backupPath)
    )

    const fatalScreen = page.locator(byTestId(TEST_IDS.recoveryFatalScreen))
    await expect(fatalScreen).toBeVisible({ timeout: 60_000 })
    const restoreButton = page.locator(
      byTestId(TEST_IDS.recoveryRestoreSnapshotButton)
    )
    await expect(restoreButton).toBeVisible()
    await expect(restoreButton).toBeEnabled()
    await expect(restoreButton).toContainText(backupDate(takenAt))
    await expect(fatalScreen).toContainText(RESTORE_NOTE)

    // Nothing is restored before the button is pressed.
    expect(fs.readFileSync(dbPath).equals(refused)).toBe(true)
    expect(fs.readFileSync(backupPath).equals(backupBytes)).toBe(true)
    expect(fs.existsSync(markerPath)).toBe(false)
    expect(restoreOriginals(runtimePath)).toEqual([])

    await stubResetDialog(launched.app)
    await restoreButton.click()
    await expect
      .poll(async () => (await resetDialogs(launched!.app)).length, {
        timeout: 30_000
      })
      .toBe(1)
    const [shown] = await resetDialogs(launched.app)
    expect(shown.title).toBe("Previous database restored")
    expect(shown.buttons).toEqual(["Restart"])
    const recoveryPath = /^Recovery files: (.+)$/m.exec(shown.detail)?.[1]
    expect(recoveryPath, "the notice names the originals folder").toBeTruthy()

    // While the notice waits: the backup is in place, the refused database is
    // kept, and the restore is recorded.
    expect(restoreOriginals(runtimePath)).toEqual([
      path.basename(recoveryPath!)
    ])
    const originals = path.join(runtimePath, path.basename(recoveryPath!))
    expect(
      fs.readFileSync(path.join(originals, DATABASE)).equals(refused),
      "the originals folder keeps the refused database as it was"
    ).toBe(true)
    expect(fs.readFileSync(dbPath).equals(backupBytes)).toBe(true)
    expect(JSON.parse(fs.readFileSync(markerPath, "utf8"))).toMatchObject({
      backup: backupName,
      takenAt
    })

    const current = captureRelaunchAttempt(
      launched.app.process(),
      harness,
      await launched.app.evaluate(() => process.pid)
    )
    attempt = current
    try {
      await pressResetDialogRestart(launched.app)
      await waitForRelaunchMain(current)
    } finally {
      current.dispose()
    }
    await closeAppAndCore(launched.app)
    launched = undefined

    // The relaunched start opens the restored database and, once it has,
    // removes the record. It runs outside Playwright, so it is stopped here
    // and the app is started once more below to look at it.
    await expect
      .poll(() => fs.existsSync(markerPath), { timeout: 90_000 })
      .toBe(false)
    await stopRelaunchedMainOnWindows(attempt)
    attempt = undefined
    await cleanupRelaunchSiblings(beforePids, runtimePath)
    siblingsSwept = true

    const restored = readDatabase(dbPath)
    expect(restored.userVersion).toBe(count)
    expect(restored.lastOpener).toBe(thisBuild)
    expect(restored.accounts).toEqual(created.accounts)
    expect(fs.existsSync(backupPath), "the backup is kept").toBe(true)
    expect(
      fs.readFileSync(path.join(originals, DATABASE)).equals(refused)
    ).toBe(true)

    // An ordinary start, still signed in.
    launched = await launchAgainstHarness(harness, { signIn: true })
    const healthy = await getCoreModuleResult(launched.page)
    expect(healthy.type, "getCoreModule().type").toBe("success")
    const healthyLog = coreModuleLogText(healthy)
    for (const event of ALL_SEEDABLE_STATUS_EVENTS) {
      expect(healthyLog).not.toContain(`_STATUS_:${event}`)
    }
    await expect(
      launched.page.locator(byTestId(TEST_IDS.libraryRoot))
    ).toBeVisible({ timeout: 60_000 })
    await expect(
      launched.page.locator(byTestId(TEST_IDS.recoveryFatalScreen))
    ).toHaveCount(0)
    expect(launched.pageErrors).toEqual([])
    await close()
    bodyDone = true
  } finally {
    if (launched) {
      await attachCoreLogOnFailure(testInfo, runtimePath, !bodyDone).catch(
        () => {}
      )
      await closeAppAndCore(launched.app)
    }
    await stopRelaunchedMainOnWindows(attempt)
    if (!siblingsSwept) await cleanupRelaunchSiblings(beforePids, runtimePath)
    await stopHarness(harness)
  }
})
