import { decodeMatrix } from "./versionMatrix.js"
import { expect, test } from "./fixtures/index.js"
import { attachCoreLogOnFailure } from "./fixtures/electronApp.js"
import { byInstanceName, byTestId, TEST_IDS } from "./helpers/selectors.js"
import {
  createInstanceViaUi,
  deleteInstanceViaUi,
  ensureLibraryInteractive,
  waitForInstallComplete
} from "./helpers/instances.js"
import { verifyCachedVanillaInstall } from "./helpers/installVerify.js"
import { readVersionInfo } from "./helpers/versionCache.js"
import { withCleanup } from "./helpers/cleanup.js"
import { goToLibrary } from "./helpers/themes.js"

const raw = process.env.E2E_VERSION_MATRIX
if (!raw) {
  throw new Error(
    "E2E_VERSION_MATRIX is unset — globalSetup did not run. " +
      "Run through `playwright test`, not by importing this spec directly."
  )
}
const MATRIX = decodeMatrix(raw)
const SEED = process.env.E2E_VERSION_SEED ?? "<unset>"

test.describe("instance install", () => {
  // The worker-scoped fixture gets no per-test `TestInfo`; `afterEach` gets both.
  test.afterEach(async ({ authenticatedApp }, testInfo) => {
    await attachCoreLogOnFailure(testInfo, authenticatedApp.harness.runtimePath)
    // A timed-out entry can leave the creation modal open over the shared
    // app; close it so the next entries don't hang behind it.
    await ensureLibraryInteractive(authenticatedApp.page)
  })

  for (const entry of MATRIX) {
    test(`installs Minecraft ${entry.id} (${entry.source}, seed ${SEED})`, async ({
      authenticatedApp
    }) => {
      const { page } = authenticatedApp
      const name = `gdl-e2e-${entry.id}`

      // The app is shared with earlier specs, so open the library first.
      await goToLibrary(page)

      await withCleanup(
        async () => {
          await createInstanceViaUi(page, { name, version: entry.id })
          await waitForInstallComplete(page, name)

          // Not launched: real Minecraft rejects the mock account's entitlement.
          const tile = page.locator(byInstanceName(name))
          await expect(tile).toHaveAttribute("data-instance-state", "inactive")
          await expect(tile).not.toHaveAttribute("data-instance-failed", "true")

          // Checked on the library tile, so later tests still find the library.
          // The play control is a plain `div` that BaseTile only mounts when the
          // instance is ready, so visible (not enabled) is the check.
          await expect(
            tile.locator(byTestId(TEST_IDS.instancePlay))
          ).toBeVisible()

          // Check the files on disk, independent of what the UI reports.
          const cachedVersion = readVersionInfo(
            authenticatedApp.harness.runtimePath,
            entry.id
          )
          const { problems } = await verifyCachedVanillaInstall(
            authenticatedApp.harness.runtimePath,
            entry.id,
            cachedVersion
          )
          if (problems.length > 0) {
            throw new Error(
              `disk verification failed for Minecraft ${entry.id}:\n` +
                problems.map((problem) => `  - ${problem}`).join("\n")
            )
          }
        },
        async () => {
          await deleteInstanceViaUi(page, name)
        },
        `cleanup for "${name}" also failed:`
      )
    })
  }
})
