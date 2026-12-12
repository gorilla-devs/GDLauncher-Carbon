import fs from "node:fs"
import path from "node:path"
import { expect, test } from "./fixtures/index.js"
import type { ElectronApplication, Page } from "playwright"
import {
  attachCoreLogOnFailure,
  getCoreProcessId,
  isCoreModulePresent,
  launchApp,
  relaunchApp,
  waitForPidExit,
  type LaunchOptions
} from "./fixtures/electronApp.js"
import { startHarness, stopHarness } from "./fixtures/mockIdp.js"
import { completeLogin, dismissStartupModals } from "./fixtures/login.js"
import { byInstanceName, byTestId, TEST_IDS } from "./helpers/selectors.js"
import {
  clickPlay,
  deleteInstanceViaUi,
  ensureLibraryInteractive,
  holdStop,
  STOP_TIMEOUT
} from "./helpers/instances.js"
import { readInstanceByName } from "./helpers/versionCache.js"
import { readInstanceConfig } from "./helpers/instanceConfig.js"
import {
  capturePristinePackinfo,
  verifyPristinePackinfo,
  classifyPackinfo,
  readPackinfo
} from "./helpers/packinfo.js"
import { readInstallAudit } from "./helpers/installAudit.js"
import { snapshotTree } from "./helpers/instanceTree.js"
import {
  changeModpackVersion,
  fetchMrpackIndex,
  installModpackVersion,
  openInstanceSettings,
  pickModpackVersionAndConfirm,
  repairModpack
} from "./helpers/modpacks.js"
import {
  MODPACK_CF_FILE,
  MODPACK_CF_FILE_OLD,
  MODPACK_CF_QUERY,
  MODPACK_MR_QUERY,
  MODPACK_MR_V_MID,
  MODPACK_MR_V_NEW
} from "./helpers/modpackFixtures.js"
import { reportCleanupFailure, withCleanup } from "./helpers/cleanup.js"

/**
 * The modpack pipeline interrupted in each phase, and recovered. Test 1 kills
 * the core while `.setup/preparing-*` fills. The apply is too short to race,
 * so test 2 rebuilds its crash state: new files with the old packinfo.
 */

/** How long the download directory is given to start filling before the test
 *  gives up on having anything to interrupt. */
const STAGING_FILL_TIMEOUT = 120_000

/** The `.setup/preparing-<uuid>` directories a pack is downloaded into before
 *  being renamed to `.setup/staging`. */
async function listPreparingDirs(setupDir: string): Promise<string[]> {
  try {
    return (await fs.promises.readdir(setupDir)).filter((n) =>
      n.startsWith("preparing-")
    )
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return []
    throw err
  }
}

/** Regular files downloaded or extracted so far under every
 *  `preparing-*` /instance. Counts without reading, since files are still
 *  being written, and treats a directory vanishing mid-walk (the rename to
 *  `staging/`) as empty: a throw would end `expect.poll` on the spot. */
async function countPreparingFiles(setupDir: string): Promise<number> {
  const walk = async (dir: string): Promise<number> => {
    const entries = await fs.promises
      .readdir(dir, { withFileTypes: true })
      .catch((err: NodeJS.ErrnoException) => {
        if (err.code === "ENOENT") return null
        throw err
      })
    if (!entries) return 0
    let count = 0
    for (const entry of entries) {
      if (entry.isDirectory()) count += await walk(path.join(dir, entry.name))
      else if (entry.isFile()) count += 1
    }
    return count
  }
  let total = 0
  for (const name of await listPreparingDirs(setupDir)) {
    total += await walk(path.join(setupDir, name, "instance"))
  }
  return total
}

/** How long the resumed change is given to complete after the relaunch: the
 *  downloads the crash cut short (the files it finished are reused from its
 *  `preparing-*`), plus the apply. Sized for a full 28 MiB re-download. */
const RESUME_TIMEOUT = 300_000

test.describe("modpack interrupted staging", () => {
  // eslint-disable-next-line no-empty-pattern
  test("a download interrupted by a core crash is resumed on the next launch", async ({}, testInfo) => {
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
    let closedBeforeLaunch = 0

    const closedCount = () => stdout.join("").split("GAME_CLOSED").length

    await withCleanup(
      async () => {
        current = await launchApp(launchOpts)
        let page = current.page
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
        const stagingDir = path.join(setupDir, "staging")

        // Start a version change without waiting for it.
        await openInstanceSettings(page, name)
        await page.click(byTestId(TEST_IDS.instanceSettingsChangeVersion))
        await pickModpackVersionAndConfirm(page, MODPACK_MR_V_NEW)

        // Wait for the download to start. On a version change that reuses most
        // mods it lasts only a couple of seconds, hence the 100 ms interval.
        await expect
          .poll(() => countPreparingFiles(setupDir), {
            timeout: STAGING_FILL_TIMEOUT,
            intervals: [100],
            message:
              "the download directory (`.setup/preparing-*`) never began " +
              "filling, so there was nothing to interrupt — the version change " +
              "may have failed outright"
          })
          .toBeGreaterThan(2)

        // SIGKILL, not app.close(): a graceful close runs the shutdown handler.
        const corePid = await getCoreProcessId(current.app)
        expect(
          corePid,
          "could not read the core process id, so it cannot be crashed"
        ).not.toBeNull()
        process.kill(corePid!, "SIGKILL")
        await waitForPidExit(corePid!)

        // The interrupted state, checked before anything touches it.
        expect(
          fs.existsSync(setupDir),
          "the crash left no `.setup/`, so there is nothing to resume from"
        ).toBe(true)
        expect(
          fs.existsSync(path.join(setupDir, "modpack-complete")),
          "the pipeline reported itself complete despite being killed mid-download"
        ).toBe(false)
        // The crash landed in the download: `preparing-*` is still there and
        // was never renamed to `staging`.
        expect(
          (await listPreparingDirs(setupDir)).length,
          "no `.setup/preparing-*` survived the crash, so it landed after the " +
            "download had finished — this run did not interrupt a download"
        ).toBeGreaterThan(0)
        expect(
          fs.existsSync(stagingDir),
          "`.setup/staging` existed when the core was killed, so the download " +
            "had already finished — this run did not interrupt a download"
        ).toBe(false)
        expect(
          (await readInstanceConfig(root)).modpack?.modrinthVersionId,
          "the instance was repinned to the new version before the change had " +
            "finished — a crash here would strand it claiming a version it does " +
            "not have on disk"
        ).toBe(MODPACK_MR_V_MID)

        // Relaunch onto the same runtime path and resume by launching. No
        // `completeLogin`: the account is kept with the runtime path.
        current = await relaunchApp(current, launchOpts)
        page = current.page
        stdout = current.stdout
        await dismissStartupModals(page)
        await ensureLibraryInteractive(page)

        closedBeforeLaunch = closedCount()
        await clickPlay(page, name)

        await expect
          .poll(
            async () =>
              (await readInstanceConfig(root)).modpack?.modrinthVersionId,
            {
              timeout: RESUME_TIMEOUT,
              message:
                "the interrupted version change never completed after a " +
                "relaunch — the instance is stuck at the old version with a " +
                "poisoned `.setup/` and no way forward from the UI"
            }
          )
          .toBe(MODPACK_MR_V_NEW)

        // `instance.json` is re-pinned before the files are placed, so it doesn't
        // mean the resume is done. `.setup/` disappearing does.
        await expect
          .poll(() => fs.existsSync(setupDir), {
            timeout: RESUME_TIMEOUT,
            message:
              "`.setup/` was never swept after the resumed change, so the " +
              "pipeline did not run to completion — the instance is left " +
              "claiming the new version with an unfinished install behind it"
          })
          .toBe(false)

        // Check against the pack's own index (Modrinth needs no API key).
        const index = await fetchMrpackIndex(MODPACK_MR_V_NEW)
        const tree = await snapshotTree(path.join(root, "instance"))
        const missing = index.files
          .map((f) => f.path)
          .filter((p) => !tree.has(p))
          .sort()

        // On failure, log whether the missing files are ones the target adds,
        // whether staging survived, and what the apply pass says it created.
        if (missing.length > 0) {
          const midIndex = await fetchMrpackIndex(MODPACK_MR_V_MID)
          const midPaths = new Set(midIndex.files.map((f) => f.path))
          const stagingLeft = fs.existsSync(stagingDir)
          console.error(
            "interrupted-resume diagnostics:\n" +
              `  missing total:           ${missing.length}\n` +
              `  ...that NEW adds:        ${missing.filter((p) => !midPaths.has(p)).length}\n` +
              `  ...shared with MID:      ${missing.filter((p) => midPaths.has(p)).length}\n` +
              `  .setup/ still present:   ${fs.existsSync(setupDir)}\n` +
              `  staging/ still present:  ${stagingLeft}\n` +
              `  staged files left:       ${stagingLeft ? (await snapshotTree(stagingDir)).size : 0}\n` +
              `  audit created:           ${JSON.stringify((await readInstallAudit(root))?.created ?? null)}`
          )
        }

        expect(
          missing,
          "the resumed change did not land every file the target version declares"
        ).toEqual([])
      },
      async (alreadyFailed) => {
        if (current) {
          try {
            if (name && closedCount() <= closedBeforeLaunch) {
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
        await stopHarness(harness)
      }
    )
  })

  test("a version change whose packinfo promotion was lost leaves the new files untouchable", async ({
    authenticatedApp
  }, testInfo) => {
    const { page, harness } = authenticatedApp
    let name: string | undefined

    await withCleanup(
      async () => {
        name = await installModpackVersion(
          page,
          MODPACK_CF_QUERY,
          "curseforge",
          MODPACK_CF_FILE_OLD
        )
        const { shortpath } = readInstanceByName(harness.runtimePath, name)
        const root = path.join(harness.runtimePath, "instances", shortpath)
        const packinfoPath = path.join(root, "packinfo.json")

        // The packinfo as it stands before the change.
        const oldPackinfoText = await fs.promises.readFile(packinfoPath, "utf8")

        await changeModpackVersion(page, name, MODPACK_CF_FILE)
        const targetPackinfo = await readPackinfo(root)
        const targetTree = await snapshotTree(path.join(root, "instance"))
        const pristineTarget = await capturePristinePackinfo(root, targetTree)
        verifyPristinePackinfo(targetPackinfo, targetPackinfo, pristineTarget)

        // Restore it: new files on disk with the old packinfo, as a crash during
        // the apply leaves them.
        await fs.promises.writeFile(packinfoPath, oldPackinfoText)

        const stale = await readPackinfo(root)
        // The paths whose bytes are already the new version's but whose stale
        // packinfo entry holds the old hash.
        const staleTracked = (await classifyPackinfo(root)).modified
        expect(
          staleTracked.length,
          "no pack file in the stale packinfo actually differs from its " +
            "current on-disk bytes — the fixture no longer proves anything " +
            "about repairing a stale record; re-measure boosted-fps' OLD -> " +
            "target delta"
        ).toBeGreaterThan(0)
        const beforeRepair = await snapshotTree(path.join(root, "instance"))

        await repairModpack(page, name)

        const afterRepair = await snapshotTree(path.join(root, "instance"))
        const audit = await readInstallAudit(root)
        expect(audit, "the repair pass wrote no install audit").not.toBeNull()

        // The repair compares against the version it repairs onto, so none of
        // them count as `modified-by-user`.
        const misclassified = staleTracked.filter((key) =>
          audit!.skipped.some(
            (s) => s.file === key && s.reason === "modified-by-user"
          )
        )
        expect(
          misclassified,
          "a pack file already reconciled by the earlier version change was " +
            "still misclassified modified-by-user against the stale packinfo " +
            "— the repair is reconciling against the recorded version instead " +
            "of the target it is repairing onto"
        ).toEqual([])

        for (const key of staleTracked) {
          // Already the target's bytes, so the repair leaves them untouched.
          expect(
            afterRepair.get(key.slice(1))?.sha256,
            `${key}'s bytes changed across the repair, even though they were ` +
              "already correct before it ran"
          ).toBe(beforeRepair.get(key.slice(1))?.sha256)
          expect(
            audit!.unchanged,
            `audit did not record ${key} as unchanged`
          ).toContain(key)
        }

        // The repair's scan now records these paths' real hashes.
        const packinfoAfterRepair = await readPackinfo(root)
        verifyPristinePackinfo(
          packinfoAfterRepair,
          targetPackinfo,
          pristineTarget,
          { keys: staleTracked, baseline: stale }
        )
      },
      async (alreadyFailed) => {
        await attachCoreLogOnFailure(
          testInfo,
          harness.runtimePath,
          alreadyFailed
        )
        // A failure inside the version or repair modal leaves it open over the
        // navbar logo, so close it first.
        const modalClose = page.locator(byTestId(TEST_IDS.modalClose)).last()
        if (await modalClose.isVisible().catch(() => false)) {
          await modalClose.dispatchEvent("click").catch(() => {})
        }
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
              `cleanup for "${name}" also failed:`
            )
          }
        }
        // Guarded so its error doesn't replace the body's.
        try {
          await ensureLibraryInteractive(page)
        } catch (cleanupError) {
          reportCleanupFailure(
            cleanupError,
            alreadyFailed,
            "cleanup: the library was not left interactive:"
          )
        }
      }
    )
  })
})
