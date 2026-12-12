import { test } from "./fixtures/index.js"
import { attachCoreLogOnFailure } from "./fixtures/electronApp.js"
import { byTestId, TEST_IDS } from "./helpers/selectors.js"
import { ensureLibraryInteractive } from "./helpers/instances.js"
import {
  cleanupInstalledMod,
  installModIntoInstance,
  openAddonPage,
  openInstanceAddons,
  searchForMod,
  type InstalledMod,
  type ModPlatform
} from "./helpers/mods.js"
import { verifyModEnabled, verifyModInstalled } from "./helpers/modVerify.js"
import { withCleanup } from "./helpers/cleanup.js"

/**
 * Installs a real mod from each platform and checks the jar on disk. Each
 * platform installs a different mod, so neither test can pass on the other's
 * files.
 */
test.describe("mod install", () => {
  // The worker-scoped fixture gets no per-test `TestInfo`; `afterEach` gets both.
  test.afterEach(async ({ installedInstance }, testInfo) => {
    await attachCoreLogOnFailure(
      testInfo,
      installedInstance.harness.runtimePath
    )
    // A failed test can leave the page on a search or add-on page, so go back
    // to the library first.
    await installedInstance.page
      .locator(byTestId(TEST_IDS.navbarLogo))
      .click({ timeout: 5_000 })
      .catch(() => {})
    await ensureLibraryInteractive(installedInstance.page)
  })

  const CASES: {
    title: string
    platform: ModPlatform
    query: string
    projectId: string
    matches: (mod: InstalledMod) => boolean
  }[] = [
    {
      title: "installs Fabric API from Modrinth",
      platform: "modrinth",
      query: "fabric api",
      projectId: "P7dR8mSH",
      matches: (mod) => mod.modrinthProjectId === "P7dR8mSH"
    },
    {
      title: "installs Sodium from CurseForge",
      platform: "curseforge",
      query: "sodium",
      projectId: "394468",
      matches: (mod) => mod.curseforgeProjectId === 394468
    }
  ]

  for (const testCase of CASES) {
    test(testCase.title, async ({ installedInstance }) => {
      const { page, instanceName, modsDir } = installedInstance

      await withCleanup(
        async () => {
          await openInstanceAddons(page, instanceName)
          await searchForMod(page, {
            platform: testCase.platform,
            query: testCase.query
          })
          await openAddonPage(page, testCase.projectId)
          await installModIntoInstance(page, { instanceName })

          // Use the file name, size and sha1 the app's mod list reports, so a CDN
          // serving something else shows up here too.
          const mods = await openInstanceAddons(page, instanceName)
          const installed = mods.find(testCase.matches)
          if (!installed) {
            throw new Error(
              `"${testCase.title}": instance.getInstanceMods for ` +
                `"${instanceName}" has no entry matching project ` +
                `${testCase.projectId} on ${testCase.platform} after install ` +
                `(got ${JSON.stringify(mods)})`
            )
          }

          // Check the jar on disk, independent of the UI.
          const diskResult = await verifyModInstalled(modsDir, {
            filename: installed.filename,
            expectedSize: installed.fileSize,
            expectedSha1: installed.sha1 ?? undefined
          })
          if (!diskResult.ok) {
            throw new Error(
              `"${testCase.title}": disk verification failed:\n` +
                diskResult.problems.map((p) => `  - ${p}`).join("\n")
            )
          }

          // A new mod is enabled.
          const enabledResult = await verifyModEnabled(
            modsDir,
            installed.filename,
            true
          )
          if (!enabledResult.ok) {
            throw new Error(
              `"${testCase.title}": enabled-state verification failed:\n` +
                enabledResult.problems.map((p) => `  - ${p}`).join("\n")
            )
          }
        },
        // Re-reads what is installed rather than trusting `installed`, so a
        // body that failed partway still gets cleaned up.
        async () => {
          await cleanupInstalledMod(
            page,
            instanceName,
            modsDir,
            testCase.matches,
            `"${testCase.title}"`
          )
        },
        `cleanup for "${testCase.title}" also failed:`
      )
    })
  }
})
