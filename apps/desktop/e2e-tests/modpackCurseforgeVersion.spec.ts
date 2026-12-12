import path from "node:path"
import { expect, test } from "./fixtures/index.js"
import { attachCoreLogOnFailure } from "./fixtures/electronApp.js"
import { byTestId, TEST_IDS } from "./helpers/selectors.js"
import {
  deleteInstanceViaUi,
  ensureLibraryInteractive
} from "./helpers/instances.js"
import { readInstanceByName } from "./helpers/versionCache.js"
import { readInstanceConfig } from "./helpers/instanceConfig.js"
import {
  capturePristinePackinfo,
  verifyPristinePackinfo,
  readPackinfo,
  type Packinfo
} from "./helpers/packinfo.js"
import { snapshotTree, type Tree } from "./helpers/instanceTree.js"
import {
  changeModpackVersion,
  installModpackVersion
} from "./helpers/modpacks.js"
import {
  MODPACK_CF_FILE,
  MODPACK_CF_FILE_OLD,
  MODPACK_CF_PROJECT,
  MODPACK_CF_QUERY
} from "./helpers/modpackFixtures.js"
import { reportCleanupFailure, withCleanup } from "./helpers/cleanup.js"

/**
 * A CurseForge modpack version change must leave the same tree and packinfo
 * as a fresh install of the target file. The twin is installed, snapshotted
 * and deleted first, since both would share a display name.
 */

function rootFor(runtimePath: string, name: string): string {
  const { shortpath } = readInstanceByName(runtimePath, name)
  return path.join(runtimePath, "instances", shortpath)
}

/** `Tree` -> sorted `[path, sha256]` pairs, so a mismatch prints the offending
 *  paths instead of an opaque `Map` diff. */
function comparable(tree: Tree): [string, string][] {
  return [...tree.entries()]
    .map(([p, e]) => [p, e.sha256] as [string, string])
    .sort(([a], [b]) => a.localeCompare(b))
}

test.describe("curseforge modpack version change", () => {
  test.afterEach(async ({ authenticatedApp }, testInfo) => {
    await attachCoreLogOnFailure(testInfo, authenticatedApp.harness.runtimePath)
    await authenticatedApp.page
      .locator(byTestId(TEST_IDS.navbarLogo))
      .click({ timeout: 5_000 })
      .catch(() => {})
    await ensureLibraryInteractive(authenticatedApp.page)
  })

  test("a version change lands where a fresh install of the target would have", async ({
    authenticatedApp
  }) => {
    const { page, harness } = authenticatedApp
    let subjectName: string | undefined

    await withCleanup(
      async () => {
        // The twin: a fresh install of the target file, removed before the
        // subject is created.
        const twinName = await installModpackVersion(
          page,
          MODPACK_CF_QUERY,
          "curseforge",
          MODPACK_CF_FILE
        )
        const twinRoot = rootFor(harness.runtimePath, twinName)
        const twinTree: Tree = await snapshotTree(
          path.join(twinRoot, "instance")
        )
        const twinPackinfo: Packinfo = await readPackinfo(twinRoot)
        const pristineTarget = await capturePristinePackinfo(twinRoot, twinTree)
        verifyPristinePackinfo(twinPackinfo, twinPackinfo, pristineTarget)

        expect(
          twinTree.size,
          "the twin install produced an empty instance tree"
        ).toBeGreaterThan(0)

        await page.click(byTestId(TEST_IDS.navbarLogo))
        await deleteInstanceViaUi(page, twinName)

        // The subject: installed at the old file, then changed to the target.
        subjectName = await installModpackVersion(
          page,
          MODPACK_CF_QUERY,
          "curseforge",
          MODPACK_CF_FILE_OLD
        )
        const subjectRoot = rootFor(harness.runtimePath, subjectName)

        const beforeConfig = await readInstanceConfig(subjectRoot)
        expect(
          beforeConfig.modpack?.curseforgeProjectId,
          `the subject instance is not pinned to project ${MODPACK_CF_PROJECT} — ` +
            "CurseForge's search ranking for MODPACK_CF_QUERY may have drifted, " +
            "so the wrong pack was opened"
        ).toBe(Number(MODPACK_CF_PROJECT))
        expect(
          beforeConfig.modpack?.curseforgeFileId,
          "the subject instance did not install the pinned OLD file"
        ).toBe(Number(MODPACK_CF_FILE_OLD))

        await changeModpackVersion(page, subjectName, MODPACK_CF_FILE)

        const subjectTree = await snapshotTree(
          path.join(subjectRoot, "instance")
        )

        expect(
          comparable(subjectTree),
          "a CurseForge version change did not leave the instance byte-identical " +
            "to a fresh install of the same target file"
        ).toEqual(comparable(twinTree))

        const afterConfig = await readInstanceConfig(subjectRoot)
        expect(
          afterConfig.modpack?.curseforgeFileId,
          "the version change did not repin the instance to the target file"
        ).toBe(Number(MODPACK_CF_FILE))
        expect(
          afterConfig.modpack?.locked,
          "the version change altered the instance's lock state"
        ).toBe(beforeConfig.modpack?.locked)

        // Equal trees don't imply equal packinfo digests, so compare those too.
        const subjectPackinfo = await readPackinfo(subjectRoot)
        const missing = [...twinPackinfo.keys()]
          .filter((k) => !subjectPackinfo.has(k))
          .sort()
        const extra = [...subjectPackinfo.keys()]
          .filter((k) => !twinPackinfo.has(k))
          .sort()

        expect(
          extra,
          "the version-changed instance's packinfo records paths a fresh " +
            "install does not — scan_dir gained a source of paths, which is " +
            "new behaviour"
        ).toEqual([])
        expect(
          missing,
          "packinfo lost entries across a version change — the skip-optimised " +
            "merge fix (process_modpack's snapshot block, run/modpack.rs) " +
            "regressed"
        ).toEqual([])
        verifyPristinePackinfo(subjectPackinfo, twinPackinfo, pristineTarget)
      },
      async (alreadyFailed) => {
        if (subjectName) {
          try {
            await page
              .locator(byTestId(TEST_IDS.navbarLogo))
              .click({ timeout: 5_000 })
              .catch(() => {})
            await deleteInstanceViaUi(page, subjectName)
          } catch (cleanupError) {
            reportCleanupFailure(
              cleanupError,
              alreadyFailed,
              `cleanup for "${subjectName}" also failed:`
            )
          }
        }
      }
    )
  })
})
