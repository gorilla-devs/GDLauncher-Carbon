import fs from "node:fs"
import path from "node:path"
import { expect, test } from "./fixtures/index.js"
import { attachCoreLogOnFailure } from "./fixtures/electronApp.js"
import { byTestId, TEST_IDS } from "./helpers/selectors.js"
import {
  deleteInstanceViaUi,
  ensureLibraryInteractive
} from "./helpers/instances.js"
import { readInstanceConfig } from "./helpers/instanceConfig.js"
import { readInstanceByName } from "./helpers/versionCache.js"
import { readPackinfo } from "./helpers/packinfo.js"
import { readInstallAudit } from "./helpers/installAudit.js"
import { snapshotTree } from "./helpers/instanceTree.js"
import {
  changeModpackVersion,
  fetchMrpackIndex,
  installModpackVersion,
  openInstanceSettings,
  packPaths,
  unlockModpack,
  unpairModpack
} from "./helpers/modpacks.js"
import {
  MODPACK_MR_QUERY,
  MODPACK_MR_SLUG,
  MODPACK_MR_V_MID,
  MODPACK_MR_V_NEW
} from "./helpers/modpackFixtures.js"
import {
  installAddonVersion,
  openAddonPage,
  openAddonVersions,
  openInstanceAddons,
  searchForMod,
  type InstalledMod
} from "./helpers/mods.js"
import { verifyModInstalled } from "./helpers/modVerify.js"

/**
 * The modpack `locked` flag, in order on one install: it starts locked,
 * unlocking enables Addons, and unpairing drops the pack. The UI updates
 * optimistically, so the tests poll `instance.json`.
 */
test.describe("modpack lock, unlock and unpair", () => {
  test.describe.configure({ mode: "serial" })

  let name: string
  let root: string
  let installedUserMod: InstalledMod

  test.beforeAll(async ({ authenticatedApp }) => {
    const { page, harness } = authenticatedApp
    name = await installModpackVersion(
      page,
      MODPACK_MR_QUERY,
      "modrinth",
      MODPACK_MR_V_MID
    )
    const { shortpath } = readInstanceByName(harness.runtimePath, name)
    root = path.join(harness.runtimePath, "instances", shortpath)
  })

  test.afterAll(async ({ authenticatedApp }) => {
    // Best effort: tidies the shared library for the next spec in this
    // worker, and never hides what the tests reported.
    if (!name) return
    try {
      await authenticatedApp.page
        .locator(byTestId(TEST_IDS.navbarLogo))
        .click({ timeout: 5_000 })
      await deleteInstanceViaUi(authenticatedApp.page, name)
    } catch (cleanupError) {
      console.error(`cleanup: deleting "${name}" also failed:`, cleanupError)
    }
  })

  test.afterEach(async ({ authenticatedApp }, testInfo) => {
    await attachCoreLogOnFailure(testInfo, authenticatedApp.harness.runtimePath)
    await authenticatedApp.page
      .locator(byTestId(TEST_IDS.navbarLogo))
      .click({ timeout: 5_000 })
      .catch(() => {})
    await ensureLibraryInteractive(authenticatedApp.page)
  })

  test("a freshly installed modpack is locked", async ({
    authenticatedApp
  }) => {
    const { page } = authenticatedApp

    const config = await readInstanceConfig(root)
    expect(
      config.modpack?.locked,
      "a freshly installed modpack instance must be locked"
    ).toBe(true)

    // The Addons tab disables its add button while the pack is locked.
    await openInstanceAddons(page, name)
    await expect(
      page.locator(byTestId(TEST_IDS.addonsAddButton)),
      "a locked modpack instance still allowed addons to be added"
    ).toBeDisabled()
  })

  test("unlocking lets a mod be installed", async ({ authenticatedApp }) => {
    const { page } = authenticatedApp

    await unlockModpack(page, name)
    // Polled: the optimistic update satisfies `unlockModpack`'s own wait
    // before the core writes the file.
    await expect
      .poll(async () => (await readInstanceConfig(root)).modpack?.locked, {
        message: "unlockModpack did not flip locked to false on disk"
      })
      .toBe(false)

    // `addonsAddButton` is on the Addons tab. A specific, different Fabric
    // API build is installed, since the pack bundles its own.
    const modsBeforeInstall = await openInstanceAddons(page, name)
    await expect(
      page.locator(byTestId(TEST_IDS.addonsAddButton)),
      "the Add Addons button stayed disabled after unlocking"
    ).toBeEnabled()
    const bundled = modsBeforeInstall.find(
      (m) => m.modrinthProjectId === "P7dR8mSH"
    )

    await searchForMod(page, { platform: "modrinth", query: "fabric api" })
    await openAddonPage(page, "P7dR8mSH")

    const versions = await openAddonVersions(page)
    const target = versions
      .filter((v) => v.fileId !== bundled?.modrinthVersionId)
      .sort(
        (a, b) => Date.parse(b.datePublished) - Date.parse(a.datePublished)
      )[0]
    expect(
      target,
      "no Fabric API build is available other than the one the pack itself " +
        `bundles (version id ${bundled?.modrinthVersionId}) — re-check the ` +
        "project's Versions tab"
    ).toBeDefined()
    await installAddonVersion(page, target)

    const mods = await openInstanceAddons(page, name)
    installedUserMod = mods.find(
      (m) =>
        m.modrinthProjectId === "P7dR8mSH" &&
        m.modrinthVersionId === target.fileId
    )!
    expect(
      installedUserMod,
      "Fabric API did not install into the unlocked instance"
    ).toBeDefined()
    expect(
      await verifyModInstalled(path.join(root, "instance", "mods"), {
        filename: installedUserMod.filename
      })
    ).toMatchObject({ ok: true })
  })

  test("a user's own mod survives a modpack version change", async ({
    authenticatedApp
  }) => {
    const { page } = authenticatedApp
    const data = path.join(root, "instance")
    const next = await fetchMrpackIndex(MODPACK_MR_V_NEW)

    // The instance never launched, so every packinfo entry is pristine. A
    // `/config/` override still in NEW is staged again on every version
    // change, unlike a `/mods/` entry whose bytes did not change.
    const packinfoBefore = await readPackinfo(root)
    const nextOverridePaths = new Set(next.overrides)
    const editKey = [...packinfoBefore.keys()].find(
      (k) => k.startsWith("/config/") && nextOverridePaths.has(k.slice(1))
    )
    expect(
      editKey,
      `no pack config in "${MODPACK_MR_SLUG}" both lives under /config/ and ` +
        "survives into the new version — re-check the pack's own overrides"
    ).toBeDefined()
    const editedRelPath = editKey!.slice(1)
    const editedBody = `e2e-modpack-lock-edited-${Date.now()}\n`
    await fs.promises.writeFile(path.join(data, editedRelPath), editedBody)

    const before = await snapshotTree(data)

    await changeModpackVersion(page, name, MODPACK_MR_V_NEW)

    const after = await snapshotTree(data)
    const rel = `mods/${installedUserMod.filename}`
    expect(
      after.get(rel)?.sha256,
      "a version change deleted or rewrote a mod the user installed themselves"
    ).toBe(before.get(rel)?.sha256)

    const audit = await readInstallAudit(root)
    expect(audit, "the version change wrote no install audit").not.toBeNull()
    expect(audit!.deleted, `audit claims it deleted ${rel}`).not.toContain(
      `/${rel}`
    )
    expect(audit!.replaced, `audit claims it replaced ${rel}`).not.toContain(
      `/${rel}`
    )
    // `created` uses packinfo paths (leading slash), like `deleted` and
    // `replaced`.
    expect(audit!.created, `audit claims it created ${rel}`).not.toContain(
      `/${rel}`
    )
    expect(
      audit!.skipped.map((s) => s.file),
      `audit claims it skipped ${rel}`
    ).not.toContain(`/${rel}`)

    // The hand-edited config also survives, byte-identical, reported
    // modified by user.
    expect(
      await fs.promises.readFile(path.join(data, editedRelPath), "utf8"),
      "the version change overwrote a user-edited pack config"
    ).toBe(editedBody)
    const editSkip = audit!.skipped.find((s) => s.file === editKey)
    expect(
      editSkip?.reason,
      `audit reason for the edited config ${editKey}`
    ).toBe("modified-by-user")

    // And the pack itself still updated around both of them: packinfo is
    // complete after the version change, unchanged files included.
    const packinfoAfter = await readPackinfo(root)
    const packinfoPathsAfter = new Set(
      [...packinfoAfter.keys()].map((k) => k.slice(1))
    )
    const nextPathSet = new Set(packPaths(next))
    const missingFromPackinfo = packPaths(next)
      .filter((p) => !packinfoPathsAfter.has(p))
      .sort()
    expect(
      missingFromPackinfo,
      "packinfo.json is missing pack files after the version change"
    ).toEqual([])
    expect(
      [...packinfoPathsAfter].filter((p) => !nextPathSet.has(p)),
      "packinfo.json records a path the new version does not declare"
    ).toEqual([])
    // `readPackinfo` returns a Map, so `.has` is the probe.
    expect(
      packinfoAfter.has(`/${rel}`),
      "packinfo.json tracks a mod the user installed themselves"
    ).toBe(false)
  })

  test("unpairing removes the modpack association entirely", async ({
    authenticatedApp
  }) => {
    const { page } = authenticatedApp

    await unpairModpack(page, name)

    // Polled for the same reason as in test 2: unpairing clears the cached
    // `modpack` before the core writes the file.
    await expect
      .poll(async () => (await readInstanceConfig(root)).modpack, {
        message: "unpair left a modpack on the instance"
      })
      // `parseModpack` maps an absent or null `modpack` key to `null`.
      .toBeNull()

    await openInstanceSettings(page, name)
    await expect(
      page.locator(byTestId(TEST_IDS.instanceSettingsChangeVersion))
    ).toHaveCount(0)
    await expect(
      page.locator(byTestId(TEST_IDS.instanceSettingsUnpair))
    ).toHaveCount(0)
  })
})
