import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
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
import { byInstanceName } from "./helpers/selectors.js"
import {
  clickPlayAndAwaitLaunched,
  holdStop,
  STOP_TIMEOUT
} from "./helpers/instances.js"
import { readInstanceByName } from "./helpers/versionCache.js"
import { readInstanceConfig } from "./helpers/instanceConfig.js"
import {
  classifyPackinfo,
  packinfoDataPath,
  readPackinfo
} from "./helpers/packinfo.js"
import { readInstallAudit } from "./helpers/installAudit.js"
import { diffTrees, snapshotTree } from "./helpers/instanceTree.js"
import {
  attachGameLogOnFailure,
  countMatchedMarkers,
  findFatalSignature,
  instanceLogsDir,
  LAUNCH_MARKER_QUORUM,
  LAUNCH_MARKERS,
  newestLogFile,
  readLogMessages,
  skipWithoutOpenGL,
  waitForLogQuiescence
} from "./helpers/gameLog.js"
import {
  changeModpackVersion,
  fetchMrpackIndex,
  installModpackVersion,
  packPaths
} from "./helpers/modpacks.js"
import {
  MODPACK_MR_QUERY,
  MODPACK_MR_SLUG,
  MODPACK_MR_V_MID,
  MODPACK_MR_V_NEW,
  MODPACK_MR_V_OLD
} from "./helpers/modpackFixtures.js"
import { reportCleanupFailure, withCleanup } from "./helpers/cleanup.js"

/**
 * Changing a modpack's version keeps what the game and the user put in the
 * instance folder while replacing, deleting and creating the pack's own files.
 * The first launch rewrites some pack configs, so edit targets are picked from
 * the files still pristine after it.
 */

test.describe("modpack lifecycle", () => {
  // eslint-disable-next-line no-empty-pattern
  test("preserves user and game data across a modpack upgrade and downgrade", async ({}, testInfo) => {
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
      pageErrors: Error[]
      stdout: string[]
    } | null = null
    let stdout: string[] = []
    let name: string | undefined
    /** The instance folder, so cleanup can attach the game log. */
    let shortpath: string | undefined
    /** `GAME_CLOSED` count just before Play, so cleanup can tell whether the
     *  game still runs. */
    let closedBeforeLaunch = 0

    // Counted: an install or version change also logs a GAME_CLOSED.
    const closedCount = () => stdout.join("").split("GAME_CLOSED").length

    await withCleanup(
      async () => {
        current = await launchApp(launchOpts)
        const page = current.page
        stdout = current.stdout
        await completeLogin(page, harness)
        await dismissStartupModals(page)

        // Every expectation below comes from the packs' own indexes.
        const mid = await fetchMrpackIndex(MODPACK_MR_V_MID)
        const next = await fetchMrpackIndex(MODPACK_MR_V_NEW)
        const old = await fetchMrpackIndex(MODPACK_MR_V_OLD)

        // --- install leg ------------------------------------------------
        name = await installModpackVersion(
          page,
          MODPACK_MR_QUERY,
          "modrinth",
          MODPACK_MR_V_MID
        )
        shortpath = readInstanceByName(harness.runtimePath, name).shortpath
        const root = path.join(harness.runtimePath, "instances", shortpath)
        const data = path.join(root, "instance")

        const afterInstall = await snapshotTree(data)
        for (const file of mid.files) {
          expect(
            afterInstall.get(file.path)?.size,
            `size of ${file.path}`
          ).toBe(file.size)
        }

        // The upgrade rewrites `packinfo.json`, and the audit's
        // `original md5:` line is checked against the md5 recorded now.
        const packinfoAtInstall = await readPackinfo(root)

        // --- launch leg ---------------------------------------------------
        const tile = page.locator(byInstanceName(name))
        closedBeforeLaunch = closedCount()
        await clickPlayAndAwaitLaunched(page, name, { stdout })

        const logsDir = instanceLogsDir(harness.runtimePath, shortpath)
        await waitForLogQuiescence(
          logsDir,
          () => closedCount() === closedBeforeLaunch
        )

        // A quiet log may be a pause mid-load, so also require the startup
        // markers (see `LAUNCH_MARKERS`).
        const launchMessages = readLogMessages(newestLogFile(logsDir))
        const fatal = findFatalSignature(launchMessages)
        expect(
          fatal,
          `the game log contains a JVM-fatal signature: ${fatal}`
        ).toBeUndefined()
        const matchedMarkers = countMatchedMarkers(
          launchMessages,
          LAUNCH_MARKERS
        )
        expect(
          matchedMarkers,
          `only ${matchedMarkers} of ${LAUNCH_MARKERS.length} startup markers ` +
            `appeared in the game log (need ${LAUNCH_MARKER_QUORUM}) — the ` +
            "client went quiet without enough corroborating evidence that it " +
            "actually reached the main menu"
        ).toBeGreaterThanOrEqual(LAUNCH_MARKER_QUORUM)

        await holdStop(tile)
        await expect
          .poll(() => closedCount(), {
            timeout: STOP_TIMEOUT,
            message:
              "the game never reported a new GAME_CLOSED after its stop " +
              "control was clicked"
          })
          .toBeGreaterThan(closedBeforeLaunch)

        const playtimeAfterLaunch = (await readInstanceConfig(root))
          .secondsPlayed

        const afterLaunch = await snapshotTree(data)
        const launchDiff = diffTrees(afterInstall, afterLaunch)
        // The pack ships `options.txt`, so look for the game's own log files
        // under `instance/logs/` instead.
        const gameOwnLogFiles = launchDiff.added.filter((p) =>
          p.startsWith("logs/")
        )
        expect(
          gameOwnLogFiles,
          "the game wrote nothing into the instance folder — this test's " +
            "premise is that it does, so every preservation assertion below " +
            "would be vacuous"
        ).not.toEqual([])

        // Files the game created or rewrote. Everything below must leave
        // these byte-identical.
        const gameWritten = [...launchDiff.added, ...launchDiff.changed]

        // --- partition + mutation leg --------------------------------------
        const beforeMutation = await classifyPackinfo(root)
        // Logged on every run: which configs the launch rewrote is useful output.
        console.log(
          `[PARTITION] pristine (${beforeMutation.pristine.length}): ${beforeMutation.pristine.join(", ")}`
        )
        console.log(
          `[PARTITION] modified (${beforeMutation.modified.length}): ${beforeMutation.modified.join(", ")}`
        )
        expect(
          beforeMutation.missing,
          "a pack file went missing during the launch"
        ).toEqual([])

        const midPaths = new Set(packPaths(mid))
        const nextPaths = new Set(packPaths(next))
        // Path -> declared sha512, to tell a file whose bytes change between
        // versions from one that only keeps its path.
        const midShaByPath = new Map(mid.files.map((f) => [f.path, f.sha512]))
        const nextShaByPath = new Map(next.files.map((f) => [f.path, f.sha512]))

        // 1. Overwrite a still-pristine pack config.
        const editTarget = beforeMutation.pristine.find(
          (k) => k.startsWith("/config/") && nextPaths.has(k.slice(1))
        )
        expect(
          editTarget,
          `no pristine pack config survived the launch to edit in ` +
            `"${MODPACK_MR_SLUG}" — the pack's mods rewrote all of them, so ` +
            "pick a different pack or a different file class"
        ).toBeDefined()
        const editedBody = `e2e-edited-${Date.now()}\n`
        await fs.promises.writeFile(
          packinfoDataPath(root, editTarget!),
          editedBody
        )

        // 2. Delete a pack file the new version still ships. The deletion is
        //    kept, but the path stays in packinfo, so it shows as `missing`
        //    afterwards. A mod only counts if its bytes change between MID and
        //    NEW (an unchanged mod is not downloaded again); this pack has
        //    none, so it falls back to a pristine override, which is always
        //    extracted again. The launch rewrites all but one config, so this
        //    is usually `/options.txt`.
        const replacedModCandidate = beforeMutation.pristine.find((k) => {
          if (!k.startsWith("/mods/")) return false
          const p = k.slice(1)
          if (!nextPaths.has(p)) return false
          const midSha = midShaByPath.get(p)
          const nextSha = nextShaByPath.get(p)
          return (
            midSha !== undefined && nextSha !== undefined && midSha !== nextSha
          )
        })
        const restagedOverrideCandidate = beforeMutation.pristine.find(
          (k) =>
            !k.startsWith("/mods/") &&
            nextPaths.has(k.slice(1)) &&
            k !== editTarget
        )
        const deleteReturningCandidate =
          replacedModCandidate ?? restagedOverrideCandidate
        expect(
          deleteReturningCandidate,
          `no pristine mod with different bytes between MID and NEW, and no ` +
            `spare pristine override, survived the launch in ` +
            `"${MODPACK_MR_SLUG}" — the version deltas must have changed; ` +
            "re-measure and re-pin modpackFixtures.ts"
        ).toBeDefined()
        const deleteReturning = deleteReturningCandidate!
        await fs.promises.rm(packinfoDataPath(root, deleteReturning))

        // 3. Delete a pack jar only the old version ships. It must stay gone.
        const deleteGoneCandidate = beforeMutation.pristine.find(
          (k) =>
            k.startsWith("/mods/") &&
            midPaths.has(k.slice(1)) &&
            !nextPaths.has(k.slice(1)) &&
            k !== deleteReturning
        )
        expect(
          deleteGoneCandidate,
          `no pristine mod in "${MODPACK_MR_SLUG}" is both present in MID and ` +
            "absent from NEW — the version deltas must have changed; " +
            "re-measure and re-pin modpackFixtures.ts"
        ).toBeDefined()
        const deleteGone = deleteGoneCandidate!
        await fs.promises.rm(packinfoDataPath(root, deleteGone))

        // 4. A user's own mod, in no pack version.
        const userMod = "mods/zz-e2e-user-mod.jar"
        await fs.promises.writeFile(path.join(data, userMod), "not-a-real-jar")

        // 5. A user's own world file.
        const userSave = "saves/e2e-world/level.dat"
        await fs.promises.mkdir(path.dirname(path.join(data, userSave)), {
          recursive: true
        })
        await fs.promises.writeFile(path.join(data, userSave), "e2e-world")

        const beforeUpgrade = await snapshotTree(data)

        // --- upgrade leg ----------------------------------------------------
        await changeModpackVersion(page, name, MODPACK_MR_V_NEW)

        const afterUpgrade = await snapshotTree(data)
        const audit = await readInstallAudit(root)
        expect(
          audit,
          "the version change wrote no install audit"
        ).not.toBeNull()

        // Leading slash stripped to match the rest of the file.
        const auditCreated = new Set(
          audit!.created.map((p) =>
            p.replace(/^instance\//, "").replace(/^\//, "")
          )
        )
        const skipReason = new Map(audit!.skipped.map((s) => [s.file, s]))

        // Created: in the new pack, not in the old one. Files the game already
        // wrote are skipped: a mod can generate a config at a path the pack
        // also ships, and that file is left alone.
        for (const p of packPaths(next)) {
          if (midPaths.has(p)) continue
          if (gameWritten.includes(p)) continue
          expect(afterUpgrade.has(p), `new pack file not created: ${p}`).toBe(
            true
          )
          expect(
            auditCreated.has(p),
            `audit did not record creating ${p}`
          ).toBe(true)
        }

        // Deleted: pristine, in the old pack, not in the new one, except the
        // two deleted by hand and anything under /saves.
        for (const key of beforeMutation.pristine) {
          const p = key.slice(1)
          if (nextPaths.has(p)) continue
          if (key === deleteGone || key === deleteReturning) continue
          expect(afterUpgrade.has(p), `stale pack file not deleted: ${p}`).toBe(
            false
          )
          expect(
            audit!.deleted,
            `audit did not record deleting ${p}`
          ).toContain(key)
        }

        // Replaced: pristine and in both versions. Mods are checked by size
        // (their checksum is verified at download); overrides have no checksum
        // anywhere in the pipeline, so they are checked by sha256 here.
        const nextByPath = new Map(next.files.map((f) => [f.path, f]))
        const nextOverrideSha256ByPath = new Map(
          next.overrideFiles.map((f) => [f.path, f.sha256])
        )
        for (const key of beforeMutation.pristine) {
          const p = key.slice(1)
          if (
            key === editTarget ||
            key === deleteGone ||
            key === deleteReturning
          )
            continue
          if (!nextPaths.has(p) || !midPaths.has(p)) continue
          const declaredFile = nextByPath.get(p)
          if (declaredFile) {
            expect(afterUpgrade.get(p)?.size, `size after replace: ${p}`).toBe(
              declaredFile.size
            )
            continue
          }
          // Not a declared file, so it must be an override.
          const declaredOverrideSha256 = nextOverrideSha256ByPath.get(p)
          expect(
            declaredOverrideSha256,
            `${p} is in packPaths(next) but neither next.files nor ` +
              "next.overrideFiles declares it"
          ).toBeDefined()
          expect(
            afterUpgrade.get(p)?.sha256,
            `override content after replace: ${p}`
          ).toBe(declaredOverrideSha256)
        }

        // Already-modified-by-the-launch files are preserved, not replaced.
        for (const key of beforeMutation.modified) {
          const p = key.slice(1)
          expect(
            afterUpgrade.get(p)?.sha256,
            `launch-modified file changed: ${p}`
          ).toBe(beforeUpgrade.get(p)?.sha256)
          expect(skipReason.get(key)?.reason, `audit reason for ${key}`).toBe(
            "modified-by-user"
          )
        }

        // The edited config: byte-identical, reported with both md5s.
        const editedPath = editTarget!.slice(1)
        expect(
          await fs.promises.readFile(path.join(data, editedPath), "utf8"),
          "the upgrade overwrote a user-edited config"
        ).toBe(editedBody)
        const editSkip = skipReason.get(editTarget!)
        expect(
          editSkip?.reason,
          `audit reason for the edited config ${editTarget}`
        ).toBe("modified-by-user")
        expect(
          editSkip?.currentMd5,
          "audit current md5 for the edited config"
        ).toBe(createHash("md5").update(editedBody).digest("hex"))
        // The original md5 comes from the packinfo read right after install.
        expect(
          editSkip?.originalMd5,
          "audit original md5 for the edited config"
        ).toBe(packinfoAtInstall.get(editTarget!)?.md5)

        // The deleted file the new version ships: stays deleted and is recorded
        // once, as deleted by the user.
        expect(
          afterUpgrade.has(deleteReturning.slice(1)),
          "a user-deleted pack file was reinstated by the new version"
        ).toBe(false)
        expect(
          skipReason.get(deleteReturning)?.reason,
          `audit reason for ${deleteReturning}`
        ).toBe("deleted-by-user")
        expect(
          auditCreated.has(deleteReturning.slice(1)),
          `audit wrongly also recorded creating ${deleteReturning}`
        ).toBe(false)

        // The jar deleted that the new version does not ship: still gone, and
        // NOT counted as a deletion the pass performed.
        expect(
          afterUpgrade.has(deleteGone.slice(1)),
          `${deleteGone} came back`
        ).toBe(false)
        expect(
          skipReason.get(deleteGone)?.reason,
          `audit reason for ${deleteGone}`
        ).toBe("deleted-by-user")
        expect(
          audit!.deleted,
          `audit wrongly recorded ${deleteGone} as a deletion the pass performed`
        ).not.toContain(deleteGone)

        // Nothing the user or the game put there was touched.
        for (const p of [userMod, userSave, ...gameWritten]) {
          expect(
            afterUpgrade.get(p)?.sha256,
            `untouched file changed: ${p}`
          ).toBe(beforeUpgrade.get(p)?.sha256)
          expect(auditCreated.has(p), `audit claims it created ${p}`).toBe(
            false
          )
          expect(audit!.deleted, `audit claims it deleted ${p}`).not.toContain(
            `/${p}`
          )
          expect(
            audit!.replaced,
            `audit claims it replaced ${p}`
          ).not.toContain(`/${p}`)
        }

        // packinfo lists every file of the new version, including the ones
        // left in place because their bytes did not change.
        const packinfoAfterUpgrade = await readPackinfo(root)
        const packinfoPathsAfterUpgrade = new Set(
          [...packinfoAfterUpgrade.keys()].map((k) => k.slice(1))
        )
        const missingFromPackinfoAfterUpgrade = packPaths(next)
          .filter((p) => !packinfoPathsAfterUpgrade.has(p))
          .sort()
        expect(
          missingFromPackinfoAfterUpgrade,
          "packinfo.json is missing pack files after the upgrade"
        ).toEqual([])
        // Mods are the files that can be left in place unchanged (overrides
        // are always extracted again), so check them on their own.
        expect(
          next.files
            .map((f) => f.path)
            .every((p) => packinfoPathsAfterUpgrade.has(p)),
          "packinfo.json is missing a files[] path after the upgrade — the " +
            "skip-optimised merge fix regressed"
        ).toBe(true)
        // Every path packinfo records must belong to the new pack: no stale
        // entries from a path the new version dropped.
        const nextPathSet = new Set(packPaths(next))
        expect(
          [...packinfoPathsAfterUpgrade].filter((p) => !nextPathSet.has(p)),
          "packinfo.json after the upgrade records a path the new version " +
            "does not declare"
        ).toEqual([])

        // --- downgrade leg ---------------------------------------------------
        const beforeMutation2 = await classifyPackinfo(root)
        // Only `deleteReturning` is missing: packinfo still records it but the
        // deletion was kept.
        expect(
          beforeMutation2.missing,
          "a pack file went missing between the upgrade and the downgrade, " +
            "beyond the already-accounted-for deleteReturning"
        ).toEqual([deleteReturning])

        const oldPaths = new Set(packPaths(old))
        const beforeDowngrade = await snapshotTree(data)

        await changeModpackVersion(page, name, MODPACK_MR_V_OLD)

        const afterDowngrade = await snapshotTree(data)
        const auditDown = await readInstallAudit(root)
        expect(
          auditDown,
          "the version change wrote no install audit"
        ).not.toBeNull()

        // Leading slash stripped, as for `auditCreated`.
        const auditCreatedDown = new Set(
          auditDown!.created.map((p) =>
            p.replace(/^instance\//, "").replace(/^\//, "")
          )
        )
        const skipReasonDown = new Map(
          auditDown!.skipped.map((s) => [s.file, s])
        )

        // Created: in OLD, not in NEW, skipping files the game already wrote
        // (the `entityculling` mod writes `config/entityculling.json`, which
        // OLD also ships).
        for (const p of packPaths(old)) {
          if (nextPaths.has(p)) continue
          if (gameWritten.includes(p)) continue
          expect(afterDowngrade.has(p), `old pack file not created: ${p}`).toBe(
            true
          )
          expect(
            auditCreatedDown.has(p),
            `audit did not record creating ${p}`
          ).toBe(true)
        }

        // Deleted: pristine (as of the post-upgrade partition), in NEW, not in
        // OLD.
        for (const key of beforeMutation2.pristine) {
          const p = key.slice(1)
          if (oldPaths.has(p)) continue
          expect(
            afterDowngrade.has(p),
            `stale pack file not deleted: ${p}`
          ).toBe(false)
          expect(
            auditDown!.deleted,
            `audit did not record deleting ${p}`
          ).toContain(key)
        }

        // Replaced: same split as in the upgrade. `deleteReturning` is missing
        // rather than pristine now, so it is skipped without an exclusion.
        const oldByPath = new Map(old.files.map((f) => [f.path, f]))
        const oldOverrideSha256ByPath = new Map(
          old.overrideFiles.map((f) => [f.path, f.sha256])
        )
        for (const key of beforeMutation2.pristine) {
          const p = key.slice(1)
          if (!oldPaths.has(p) || !nextPaths.has(p)) continue
          const declaredFile = oldByPath.get(p)
          if (declaredFile) {
            expect(
              afterDowngrade.get(p)?.size,
              `size after replace: ${p}`
            ).toBe(declaredFile.size)
            continue
          }
          const declaredOverrideSha256 = oldOverrideSha256ByPath.get(p)
          expect(
            declaredOverrideSha256,
            `${p} is in packPaths(old) but neither old.files nor ` +
              "old.overrideFiles declares it"
          ).toBeDefined()
          expect(
            afterDowngrade.get(p)?.sha256,
            `override content after replace: ${p}`
          ).toBe(declaredOverrideSha256)
        }

        // Already-modified files (including the edited config) are preserved,
        // not replaced.
        for (const key of beforeMutation2.modified) {
          const p = key.slice(1)
          expect(
            afterDowngrade.get(p)?.sha256,
            `modified file changed: ${p}`
          ).toBe(beforeDowngrade.get(p)?.sha256)
          expect(
            skipReasonDown.get(key)?.reason,
            `audit reason for ${key}`
          ).toBe("modified-by-user")
        }

        // The edited config survives a SECOND version change.
        expect(
          await fs.promises.readFile(path.join(data, editedPath), "utf8"),
          "the downgrade overwrote a user-edited config that survived the upgrade"
        ).toBe(editedBody)

        // Nothing the user or the game put there was touched, across either
        // version change.
        for (const p of [userMod, userSave, ...gameWritten]) {
          expect(
            afterDowngrade.get(p)?.sha256,
            `untouched file changed: ${p}`
          ).toBe(beforeDowngrade.get(p)?.sha256)
          expect(auditCreatedDown.has(p), `audit claims it created ${p}`).toBe(
            false
          )
          expect(
            auditDown!.deleted,
            `audit claims it deleted ${p}`
          ).not.toContain(`/${p}`)
          expect(
            auditDown!.replaced,
            `audit claims it replaced ${p}`
          ).not.toContain(`/${p}`)
        }

        // packinfo lists every file of the old version.
        const packinfoAfterDowngrade = await readPackinfo(root)
        const packinfoPathsAfterDowngrade = new Set(
          [...packinfoAfterDowngrade.keys()].map((k) => k.slice(1))
        )
        const missingFromPackinfoAfterDowngrade = packPaths(old)
          .filter((p) => !packinfoPathsAfterDowngrade.has(p))
          .sort()
        expect(
          missingFromPackinfoAfterDowngrade,
          "packinfo.json is missing pack files after the downgrade"
        ).toEqual([])
        expect(
          old.files
            .map((f) => f.path)
            .every((p) => packinfoPathsAfterDowngrade.has(p)),
          "packinfo.json is missing a files[] path after the downgrade — the " +
            "skip-optimised merge fix regressed"
        ).toBe(true)
        const oldPathSet = new Set(packPaths(old))
        expect(
          [...packinfoPathsAfterDowngrade].filter((p) => !oldPathSet.has(p)),
          "packinfo.json after the downgrade records a path the old version " +
            "does not declare"
        ).toEqual([])

        // Checked on disk, not through packinfo: deletion only visits paths
        // packinfo records, so a stale file it lost would stay behind. Every
        // file under a folder the pack has ever used must be declared by OLD,
        // be one of this test's edits, or have been written by the game.
        const packOwnedPrefixes = new Set(
          [...packPaths(mid), ...packPaths(next), ...packPaths(old)].map(
            (p) => p.split("/")[0]
          )
        )
        const explainedByMutation = new Set([userMod, userSave, editedPath])
        const explainedByGame = new Set(gameWritten)
        const unexplainedOnDisk = [...afterDowngrade.keys()]
          .filter((p) => packOwnedPrefixes.has(p.split("/")[0]))
          .filter(
            (p) =>
              !oldPathSet.has(p) &&
              !explainedByMutation.has(p) &&
              !explainedByGame.has(p)
          )
          .sort()

        expect(
          unexplainedOnDisk,
          "physically present pack-owned files the downgrade cannot account " +
            "for — the stale-survivor leak (fixed by the packinfo merge and " +
            "the planner-driven, universe-wide deletion pass) has returned"
        ).toEqual([])

        // Playtime grew during the launch and never went down.
        const finalConfig = await readInstanceConfig(root)
        expect(
          finalConfig.secondsPlayed,
          "no playtime was ever recorded for the launch"
        ).toBeGreaterThan(0)
        expect(
          finalConfig.secondsPlayed,
          "playtime went backwards across a version change"
        ).toBeGreaterThanOrEqual(playtimeAfterLaunch)
        expect(
          finalConfig.name,
          "instance name changed across a version change"
        ).toBe(name)
      },
      async (alreadyFailed) => {
        if (current) {
          try {
            // Only stop a game that still runs; clicking the toggle on a
            // stopped game would launch it again.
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
          await attachGameLogOnFailure(
            testInfo,
            harness.runtimePath,
            shortpath,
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
