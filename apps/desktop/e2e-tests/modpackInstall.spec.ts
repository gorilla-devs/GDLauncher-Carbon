import { verifyFreshPack } from "./helpers/freshPack.js"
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
import { classifyPackinfo, readPackinfo } from "./helpers/packinfo.js"
import { snapshotTree } from "./helpers/instanceTree.js"
import {
  fetchMrpackIndex,
  installModpackLatest,
  installModpackVersion,
  packPaths
} from "./helpers/modpacks.js"
import {
  MODPACK_CF_FILE,
  MODPACK_CF_PROJECT,
  MODPACK_CF_QUERY,
  MODPACK_MR_PROJECT,
  MODPACK_MR_QUERY
} from "./helpers/modpackFixtures.js"
import { withCleanup } from "./helpers/cleanup.js"

/**
 * One modpack install per platform: Modrinth from the Overview button,
 * checked against its `.mrpack` index; CurseForge from a pinned Versions row,
 * checked for a packinfo that matches the tree (no index without an API key).
 */
test.describe("modpack install", () => {
  test.afterEach(async ({ authenticatedApp }, testInfo) => {
    await attachCoreLogOnFailure(testInfo, authenticatedApp.harness.runtimePath)
    await authenticatedApp.page
      .locator(byTestId(TEST_IDS.navbarLogo))
      .click({ timeout: 5_000 })
      .catch(() => {})
    await ensureLibraryInteractive(authenticatedApp.page)
  })

  test("installs the latest Modrinth modpack and lays every pack file on disk", async ({
    authenticatedApp
  }) => {
    const { page, harness } = authenticatedApp

    let name: string | undefined
    await withCleanup(
      async () => {
        name = await installModpackLatest(page, MODPACK_MR_QUERY, "modrinth")
        const { shortpath } = readInstanceByName(harness.runtimePath, name)
        const root = path.join(harness.runtimePath, "instances", shortpath)

        // "Latest" moves, so read back the version the app resolved.
        const config = await readInstanceConfig(root)
        const versionId = config.modpack?.modrinthVersionId
        expect(
          versionId,
          "the installed instance recorded no Modrinth modpack version"
        ).toBeTruthy()

        const index = await fetchMrpackIndex(versionId!)
        const tree = await snapshotTree(path.join(root, "instance"))

        // Files and client overrides against the pack's own archive.
        await verifyFreshPack(root, index, tree)

        // instance.json records which pack this is and took its Minecraft and
        // loader versions.
        expect(
          config.modpack?.modrinthProjectId,
          "wrong Modrinth project id recorded on instance.json"
        ).toBe(MODPACK_MR_PROJECT)
        expect(
          config.modpack?.locked,
          "a freshly installed modpack instance must be locked"
        ).toBe(true)
        expect(
          config.mcVersion,
          "installed Minecraft version does not match the pack's own index"
        ).toBe(index.minecraft)
        const loader = config.modloaders[0]
        expect(
          loader?.type.toLowerCase(),
          "installed loader type does not match the pack's own index"
        ).toBe(index.loader.type)
        expect(
          loader?.version,
          "installed loader version does not match the pack's own index"
        ).toBe(index.loader.version)

        // Setup is finished.
        expect(
          fs.existsSync(path.join(root, ".setup")),
          ".setup/ should be gone after a completed install"
        ).toBe(false)

        // packinfo covers the pack's files and overrides, and every recorded
        // hash matches the disk.
        const info = await readPackinfo(root)
        expect(
          [...info.keys()].map((k) => k.slice(1)).sort(),
          "packinfo.json's key set does not match the pack's own declared files+overrides"
        ).toEqual(packPaths(index))
        const status = await classifyPackinfo(root)
        expect(
          status.modified,
          "a freshly installed pack file already differs from its recorded hash"
        ).toEqual([])
        expect(
          status.missing,
          "a freshly installed pack file is absent from disk"
        ).toEqual([])
      },
      async () => {
        if (name) {
          await deleteInstanceViaUi(page, name)
        }
      },
      'cleanup for "installs the latest Modrinth modpack and lays every pack file on disk" also failed:'
    )
  })

  test("installs a pinned CurseForge modpack version and every file it wrote is accounted for in packinfo", async ({
    authenticatedApp
  }) => {
    const { page, harness } = authenticatedApp

    let name: string | undefined
    await withCleanup(
      async () => {
        name = await installModpackVersion(
          page,
          MODPACK_CF_QUERY,
          "curseforge",
          MODPACK_CF_FILE
        )
        const { shortpath } = readInstanceByName(harness.runtimePath, name)
        const root = path.join(harness.runtimePath, "instances", shortpath)

        const config = await readInstanceConfig(root)

        expect(
          config.modpack?.curseforgeProjectId,
          "wrong CurseForge project id recorded on instance.json"
        ).toBe(Number(MODPACK_CF_PROJECT))
        expect(
          config.modpack?.curseforgeFileId,
          "instance.json's file_id does not match the pinned fileId"
        ).toBe(Number(MODPACK_CF_FILE))
        expect(
          config.modpack?.locked,
          "a freshly installed modpack instance must be locked"
        ).toBe(true)
        expect(
          config.mcVersion,
          "installed instance recorded no Minecraft version"
        ).toBeTruthy()
        const loader = config.modloaders[0]
        expect(loader?.type.toLowerCase(), "boosted-fps is a Fabric pack").toBe(
          "fabric"
        )

        expect(
          fs.existsSync(path.join(root, ".setup")),
          ".setup/ should be gone after a completed install"
        ).toBe(false)

        // No index without an API key, so check packinfo against the tree.
        const tree = await snapshotTree(path.join(root, "instance"))
        const info = await readPackinfo(root)
        expect(
          [...info.keys()].map((k) => k.slice(1)).sort(),
          "packinfo.json's key set does not match the on-disk instance/ tree"
        ).toEqual([...tree.keys()].sort())
        const status = await classifyPackinfo(root)
        expect(
          status.modified,
          "a freshly installed pack file already differs from its recorded hash"
        ).toEqual([])
        expect(
          status.missing,
          "a freshly installed pack file is absent from disk"
        ).toEqual([])
      },
      async () => {
        if (name) {
          await deleteInstanceViaUi(page, name)
        }
      },
      'cleanup for "installs a pinned CurseForge modpack version and every file it wrote is accounted for in packinfo" also failed:'
    )
  })
})
