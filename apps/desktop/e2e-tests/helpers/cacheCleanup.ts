/**
 * Drives the Settings -> "Clean up" cache cleanup through the real UI. Its
 * scopes cover the whole runtime path, not one instance.
 */

import { expect, type Page } from "@playwright/test"
import { byTestId, TEST_IDS } from "./selectors.js"

/** The cleanup deletes whole trees (`assets/` alone can be tens of thousands
 *  of files), so it gets far more time than a UI action, but stays below the
 *  test timeout so a stuck cleanup still fails with its `finally` run. */
const CLEANUP_TIMEOUT = 180_000

/** Which caches a cleanup run clears. Both are always stated. */
export interface CacheScopes {
  gdlauncher: boolean
  minecraft: boolean
}

/**
 * Runs a cache cleanup through the Settings UI and waits for it to finish.
 * `scopes` is set, not toggled: the modal opens with `gdlauncher` checked,
 * which wipes DB tables the caller may assert on.
 */
export async function runCacheCleanup(
  page: Page,
  scopes: CacheScopes
): Promise<void> {
  await page.click(byTestId(TEST_IDS.navbarSettings))
  await page.click(byTestId(TEST_IDS.settingsCacheCleanupOpen))

  const rows: [string, boolean][] = [
    [TEST_IDS.cacheCleanupScopeGdlauncher, scopes.gdlauncher],
    [TEST_IDS.cacheCleanupScopeMinecraft, scopes.minecraft]
  ]

  for (const [testId, wanted] of rows) {
    const row = page.locator(byTestId(testId))
    await expect(row).toBeVisible()

    if ((await row.getAttribute("data-checked")) !== String(wanted)) {
      await row.click()
    }

    // The click is a no-op when the row already matches, so check the state:
    // otherwise a selector that stopped matching would clear the wrong scope.
    await expect(row, {
      message:
        `cache cleanup scope "${testId}" did not settle to ${wanted} — the ` +
        "cleanup would have run against the wrong caches"
    }).toHaveAttribute("data-checked", String(wanted))
  }

  await page.click(byTestId(TEST_IDS.cacheCleanupStart))

  // Only the `done` phase renders this panel; a failed run times out here.
  await expect(page.locator(byTestId(TEST_IDS.cacheCleanupDone)), {
    message: `cache cleanup did not report completion within ${CLEANUP_TIMEOUT}ms`
  }).toBeVisible({ timeout: CLEANUP_TIMEOUT })

  await page.click(byTestId(TEST_IDS.modalClose))
}
