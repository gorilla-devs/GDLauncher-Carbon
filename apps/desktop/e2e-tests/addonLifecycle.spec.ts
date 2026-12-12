import fs from "node:fs"
import path from "node:path"
import { expect, test } from "./fixtures/index.js"
import { attachCoreLogOnFailure } from "./fixtures/electronApp.js"
import { byTestId, TEST_IDS } from "./helpers/selectors.js"
import { ensureLibraryInteractive } from "./helpers/instances.js"
import { ADDON_FIXTURES, addonDir } from "./helpers/addonFixtures.js"
import { readInstanceByName } from "./helpers/versionCache.js"
import {
  cleanupInstalledMod,
  deleteModViaUi,
  installAddonVersion,
  openAddonPage,
  openAddonVersions,
  openInstanceAddons,
  searchForMod,
  toggleModEnabled,
  waitForModFilenameChange,
  type InstalledMod
} from "./helpers/mods.js"
import { withCleanup } from "./helpers/cleanup.js"

/**
 * True for an in-flight download (`carbon_net` writes `<file>.__gdl_part~`
 * and renames it when done), excluded from the install diff.
 */
const isPartFile = (name: string) => name.endsWith(".__gdl_part~")

/**
 * How long the addon list gets to catch up with a file already on disk. A
 * resource pack's install wait already reads that list, so the first poll
 * normally passes. The poll leaves `page` on the instance's Addons tab, which
 * `toggleModEnabled` needs.
 */
const RECONCILIATION_WAIT = 30_000

/**
 * Full lifecycle for file-backed addons. Resource packs, shaders and
 * datapacks share one code path that differs only by folder (covered by
 * `addonPlacement.spec.ts`), so resource packs stand in for all three.
 * Worlds are folders with no enable toggle and are not covered here.
 */
test.describe("addon lifecycle (file-backed types)", () => {
  test.describe.configure({ mode: "serial" })

  // `installedInstance` is worker-scoped, so `afterEach` is the hook that
  // gets both its value and the test's `TestInfo`.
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

  const fixture = ADDON_FIXTURES.find(
    (f) => f.addonType === "resourcepacks" && f.platform === "modrinth"
  )
  if (!fixture) {
    throw new Error(
      'addonLifecycle.spec.ts: ADDON_FIXTURES has no "resourcepacks"/"modrinth" ' +
        "entry — helpers/addonFixtures.ts may have changed shape"
    )
  }

  // Keyed on the project id, so cleanup finds the addon even if the test
  // failed before reading a filename.
  const matchesFixture = (mod: InstalledMod) =>
    mod.modrinthProjectId === fixture.projectId

  test("installs, disables, re-enables, moves to a newer build and deletes a resource pack", async ({
    installedInstance
  }) => {
    const { page, harness, instanceName } = installedInstance
    const { shortpath } = readInstanceByName(harness.runtimePath, instanceName)

    // Addon folders live under the instance's `instance/` data folder.
    const instanceRoot = path.join(harness.runtimePath, "instances", shortpath)
    const instanceDataPath = path.join(instanceRoot, "instance")
    const dir = addonDir(instanceDataPath, "resourcepacks")

    const before = fs.existsSync(dir) ? fs.readdirSync(dir) : []

    // A cleanup failure never replaces a failing body's error (see
    // `withCleanup`).
    await withCleanup(
      async () => {
        await openInstanceAddons(page, instanceName)
        await searchForMod(page, {
          query: fixture.query,
          platform: fixture.platform,
          searchType: fixture.searchType
        })
        // Only an addon page opened with `?instanceId=` renders an install
        // control (see `TEST_IDS.addonInstallButton`).
        await openAddonPage(page, fixture.projectId)

        // Install an older build so the version move later has somewhere to go.
        const versions = await openAddonVersions(page)
        const byNewestFirst = [...versions].sort(
          (a, b) => Date.parse(b.datePublished) - Date.parse(a.datePublished)
        )
        const oldest = byNewestFirst[byNewestFirst.length - 1]
        const newest = byNewestFirst[0]
        expect(oldest.fileId, {
          message:
            "this lifecycle needs two distinct builds to move between; the " +
            "fixture reported only one for this instance's Minecraft version"
        }).not.toBe(newest.fileId)

        // The oldest, not the second-newest: the two newest builds have the
        // same sha1, and the app identifies an installed file by its hash, so
        // the second-newest would reconcile as the newest.
        await installAddonVersion(page, oldest)

        const after = fs.existsSync(dir) ? fs.readdirSync(dir) : []
        const added = after.filter((f) => !before.includes(f) && !isPartFile(f))
        expect(added, {
          message: `resource pack install produced no new entry in ${dir}`
        }).toHaveLength(1)
        const filename = added[0]

        // The list can lag disk after an install (the periodic metadata cache
        // pass), so poll.
        let listed: InstalledMod[] = []
        await expect
          .poll(
            async () => {
              listed = await openInstanceAddons(page, instanceName)
              return listed.some((m) => m.filename === filename)
            },
            {
              timeout: RECONCILIATION_WAIT,
              message: `the app's own list never reported "${filename}"`
            }
          )
          .toBe(true)

        // Disable: the file gains `.disabled` on disk, and the app agrees.
        await toggleModEnabled(page, filename, false)
        await expect
          .poll(() => fs.existsSync(path.join(dir, `${filename}.disabled`)), {
            message: "disabling must rename the pack to <name>.disabled on disk"
          })
          .toBe(true)
        expect(fs.existsSync(path.join(dir, filename))).toBe(false)

        listed = await openInstanceAddons(page, instanceName)
        expect(listed.find((m) => m.filename === filename)?.enabled).toBe(false)

        // Re-enable: back to the original name. `toggleModEnabled` finds the
        // row by the cached base filename, which never carries `.disabled`.
        await toggleModEnabled(page, filename, true)
        await expect
          .poll(() => fs.existsSync(path.join(dir, filename)), {
            message: "re-enabling must restore the original filename"
          })
          .toBe(true)
        expect(fs.existsSync(path.join(dir, `${filename}.disabled`))).toBe(
          false
        )

        listed = await openInstanceAddons(page, instanceName)
        expect(listed.find((m) => m.filename === filename)?.enabled).toBe(true)

        // Move to the newest build from the Versions tab ("Switch Version"):
        // the new file replaces the old one (`replaces_mod`). Non-mod addons
        // have no modloader in their version data, so `Mod.has_update` is
        // always false and the row's update button never shows for them.
        await openInstanceAddons(page, instanceName)
        await searchForMod(page, {
          query: fixture.query,
          platform: fixture.platform,
          searchType: fixture.searchType
        })
        await openAddonPage(page, fixture.projectId)
        await openAddonVersions(page)
        await installAddonVersion(page, newest)

        const updated = await waitForModFilenameChange(page, instanceName, {
          oldFilename: filename,
          matches: matchesFixture
        })
        await expect
          .poll(() => fs.existsSync(path.join(dir, updated.filename)), {
            message: "moving to the newer build must put its file on disk"
          })
          .toBe(true)
        expect(fs.existsSync(path.join(dir, filename))).toBe(false)

        // Delete: gone from disk, both spellings.
        await deleteModViaUi(page, updated.filename)
        await expect
          .poll(() => fs.existsSync(path.join(dir, updated.filename)), {
            message: "deleting a resource pack must remove it from disk"
          })
          .toBe(false)
        expect(
          fs.existsSync(path.join(dir, `${updated.filename}.disabled`))
        ).toBe(false)

        listed = await openInstanceAddons(page, instanceName)
        expect(
          listed.find((m) => m.filename === updated.filename)
        ).toBeUndefined()
      },
      // Removes the resource pack if the body failed before or during the
      // delete, so later specs sharing `installedInstance` start clean.
      async () => {
        await cleanupInstalledMod(
          page,
          instanceName,
          dir,
          matchesFixture,
          "cleanupResourcePack"
        )
      },
      'cleanup for "installs, disables, re-enables, moves to a newer ' +
        'build and deletes a resource pack" also failed:'
    )
  })
})
