import fs from "node:fs"
import path from "node:path"
import { expect, test } from "./fixtures/index.js"
import type { Locator, Page } from "@playwright/test"
import { attachCoreLogOnFailure } from "./fixtures/electronApp.js"
import { byTestId, TEST_IDS } from "./helpers/selectors.js"
import {
  deleteInstanceViaUi,
  ensureLibraryInteractive,
  runInstallAndWait
} from "./helpers/instances.js"
import { readInstanceByName } from "./helpers/versionCache.js"
import { classifyPackinfo, packinfoDataPath } from "./helpers/packinfo.js"
import { readInstallAudit } from "./helpers/installAudit.js"
import { snapshotTree } from "./helpers/instanceTree.js"
import {
  fetchMrpackIndex,
  installModpackVersion,
  openInstance
} from "./helpers/modpacks.js"
import {
  MODPACK_MR_QUERY,
  MODPACK_MR_SLUG,
  MODPACK_MR_V_MID
} from "./helpers/modpackFixtures.js"
import { reportCleanupFailure, withCleanup } from "./helpers/cleanup.js"

/**
 * The repair preview matches what the repair then does, with and without
 * "Also re-enable disabled pack mods". The preview targets the recorded
 * `packinfo.json`, so the tests start from a fresh install.
 */

/** The counts block has one line per non-zero bucket (`countRows`) and no row
 *  ids, so a count is read by matching its sentence
 *  (`packages/i18n/locale/english/instances.json`). */
const MODIFIED_PHRASE = /(\d+) modified files? will be reset/
const DELETED_PHRASE = /(\d+) missing files? will be restored/
const DISABLED_KEPT_PHRASE = /(\d+) mods? will stay disabled/
const RE_ENABLED_PHRASE = /(\d+) mods? will be re-enabled/

function extractCount(countsText: string, phrase: RegExp): number {
  const match = countsText.match(phrase)
  return match ? Number(match[1]) : 0
}

/**
 * One `repair-preview-entry` row, found by the full path in its `title`
 * attribute, which stays whole where the visible text is truncated.
 */
function repairEntryRow(page: Page, filePath: string): Locator {
  const escaped = filePath.replace(/(["\\])/g, "\\$1")
  return page
    .locator(byTestId(TEST_IDS.repairPreviewEntry))
    .filter({ has: page.locator(`[title="${escaped}"]`) })
}

test.describe("modpack repair preview", () => {
  test("repair preview counts match what repair then does", async ({
    authenticatedApp
  }, testInfo) => {
    const { page, harness } = authenticatedApp
    let name: string | undefined
    await withCleanup(
      async () => {
        const index = await fetchMrpackIndex(MODPACK_MR_V_MID)
        name = await installModpackVersion(
          page,
          MODPACK_MR_QUERY,
          "modrinth",
          MODPACK_MR_V_MID
        )
        const { shortpath } = readInstanceByName(harness.runtimePath, name)
        const root = path.join(harness.runtimePath, "instances", shortpath)
        const data = path.join(root, "instance")

        const status = await classifyPackinfo(root)

        // Delete, truncate and edit: pristine overrides, the simplest to seed.
        const overridePaths = new Set(index.overrides)
        const overrideCandidates = status.pristine.filter((k) =>
          overridePaths.has(k.slice(1))
        )
        const deletedKey = overrideCandidates[0]
        const corruptKey = overrideCandidates[1]
        const editKey = overrideCandidates[2]

        // Disable: a pristine `.files` mod, since the case is a pack mod the
        // user disabled.
        const declaredPaths = new Set(index.files.map((f) => f.path))
        const modCandidates = status.pristine.filter(
          (k) =>
            declaredPaths.has(k.slice(1)) &&
            k.startsWith("/mods/") &&
            k !== deletedKey &&
            k !== corruptKey &&
            k !== editKey
        )
        const disabledKey = modCandidates[0]

        for (const [label, key] of [
          ["a first pristine override to delete", deletedKey],
          ["a second pristine override to truncate", corruptKey],
          ["a third pristine override to edit", editKey],
          ["a pristine pack mod to disable", disabledKey]
        ] as const) {
          expect(
            key,
            `no pristine candidate was available as ${label} in ` +
              `"${MODPACK_MR_SLUG}" — the fixture's shape must have changed; ` +
              "re-measure it"
          ).toBeDefined()
        }

        const deletedDeclared = index.overrideFiles.find(
          (f) => f.path === deletedKey.slice(1)
        )
        expect(
          deletedDeclared,
          `"${deletedKey}" is in classifyPackinfo's pristine list and in ` +
            `${MODPACK_MR_V_MID}'s own declared overrides, but ` +
            "parseMrpackIndex's overrideFiles has no entry for it"
        ).toBeDefined()

        const before = await snapshotTree(data)

        await fs.promises.rm(packinfoDataPath(root, deletedKey))
        await fs.promises.writeFile(packinfoDataPath(root, corruptKey), "")
        const editedBody = "e2e-repair-preview-edit\n"
        await fs.promises.writeFile(packinfoDataPath(root, editKey), editedBody)
        const disabledEnabledPath = packinfoDataPath(root, disabledKey)
        await fs.promises.rename(
          disabledEnabledPath,
          `${disabledEnabledPath}.disabled`
        )

        await openInstance(page, name)
        await page.click(byTestId(TEST_IDS.instanceMenuTrigger))
        const menuEntry = page.locator(byTestId(TEST_IDS.instanceMenuRepair))
        await expect(
          menuEntry,
          `the repair menu entry was disabled for "${name}" — the instance ` +
            "has no modpack association"
        ).toBeEnabled()
        await menuEntry.click()

        const counts = page.locator(byTestId(TEST_IDS.repairPreviewCounts))
        await expect(
          counts,
          "the repair preview's counts block never appeared"
        ).toBeVisible()
        const countsText = await counts.innerText()

        expect(
          extractCount(countsText, MODIFIED_PHRASE),
          `expected 2 files-modified in the preview counts (truncated + ` +
            `edited), got counts text: ${JSON.stringify(countsText)}`
        ).toBe(2)
        expect(
          extractCount(countsText, DELETED_PHRASE),
          `expected 1 file-deleted in the preview counts, got counts text: ` +
            JSON.stringify(countsText)
        ).toBe(1)
        expect(
          extractCount(countsText, DISABLED_KEPT_PHRASE),
          `expected 1 disabled-mod-kept in the preview counts (re-enable ` +
            `unticked), got counts text: ${JSON.stringify(countsText)}`
        ).toBe(1)

        const advanced = page.locator(byTestId(TEST_IDS.repairAdvanced))
        await expect(advanced).toBeHidden()
        await page.click(byTestId(TEST_IDS.repairAdvancedToggle))
        await expect(advanced).toBeVisible()

        const content = page.locator(byTestId(TEST_IDS.repairContent))
        const confirm = page.locator(byTestId(TEST_IDS.repairModpackConfirm))
        const originalSize = await page.evaluate(() => ({
          width: window.innerWidth,
          height: window.innerHeight
        }))
        try {
          await page.setViewportSize({ width: 830, height: 520 })
          await expect(confirm).toBeInViewport({ ratio: 1 })
          // Electron can acknowledge the viewport change before the modal
          // has resized. Check the scroll range once layout catches up.
          await expect
            .poll(() =>
              content.evaluate((el) => {
                el.scrollTop = el.scrollHeight
                return {
                  scrolled: el.scrollTop > 0,
                  fits: el.scrollWidth <= el.clientWidth
                }
              })
            )
            .toEqual({ scrolled: true, fits: true })
          await expect(confirm).toBeInViewport({ ratio: 1 })
        } finally {
          await page.setViewportSize(originalSize)
        }

        const expectedVerdicts: [string, string][] = [
          [deletedKey, "will restore missing file"],
          [corruptKey, "will reset changes"],
          [editKey, "will reset changes"],
          [disabledKey, "will stay disabled"]
        ]
        for (const [filePath, verdict] of expectedVerdicts) {
          const row = repairEntryRow(page, filePath)
          await expect(
            row,
            `no repair-preview-entry row rendered for "${filePath}" after ` +
              "opening Advanced"
          ).toHaveCount(1)
          await expect(
            row.locator("[data-file-note]"),
            `"${filePath}"'s preview row did not show the expected verdict`
          ).toHaveText(verdict)
        }

        await runInstallAndWait(page, name, "instance.repairModpack", () =>
          page.click(byTestId(TEST_IDS.repairModpackConfirm))
        )

        const after = await snapshotTree(data)
        const audit = await readInstallAudit(root)
        expect(audit, "repair wrote no install audit").not.toBeNull()

        // Deleted -> restored: the same bytes as before and as the pack
        // declares, recorded as created.
        expect(
          after.get(deletedKey.slice(1))?.sha256,
          "repair did not restore the deleted pack file"
        ).toBe(before.get(deletedKey.slice(1))?.sha256)
        expect(
          after.get(deletedKey.slice(1))?.sha256,
          "the restored file's bytes do not match the pack's own declared content"
        ).toBe(deletedDeclared!.sha256)
        expect(
          audit!.created,
          `audit did not record creating ${deletedKey}`
        ).toContain(deletedKey)

        // Truncated -> repaired: the same bytes as the original, recorded as
        // replaced.
        expect(
          after.get(corruptKey.slice(1))?.size,
          "repair did not repair the truncated pack file"
        ).toBeGreaterThan(0)
        expect(
          after.get(corruptKey.slice(1))?.sha256,
          "the repaired file's bytes do not match its own pristine original"
        ).toBe(before.get(corruptKey.slice(1))?.sha256)
        expect(
          audit!.replaced,
          `audit did not record repairing ${corruptKey}`
        ).toContain(corruptKey)

        // Edited config -> reset to the pack's own bytes.
        const editedFileNow = await fs.promises.readFile(
          packinfoDataPath(root, editKey),
          "utf8"
        )
        expect(
          editedFileNow,
          "repair left the user's edit in place instead of repairing it"
        ).not.toBe(editedBody)
        expect(
          after.get(editKey.slice(1))?.sha256,
          "the reset file's bytes do not match its own pristine original"
        ).toBe(before.get(editKey.slice(1))?.sha256)
        expect(
          audit!.replaced,
          `audit did not record repairing ${editKey}`
        ).toContain(editKey)

        // Disabled mod -> left disabled, recorded as skipped (disabled by
        // user), never re-enabled.
        expect(
          fs.existsSync(disabledEnabledPath),
          "repair re-enabled the disabled mod even though the checkbox was " +
            "never ticked"
        ).toBe(false)
        expect(
          fs.existsSync(`${disabledEnabledPath}.disabled`),
          "the disabled mod's .disabled twin is gone after repair"
        ).toBe(true)
        expect(
          audit!.skipped.find((s) => s.file === disabledKey)?.reason,
          `audit did not record ${disabledKey} as skipped/disabled-by-user`
        ).toBe("disabled-by-user")
      },
      async (alreadyFailed) => {
        await attachCoreLogOnFailure(
          testInfo,
          harness.runtimePath,
          alreadyFailed
        )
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
              'cleanup for "repair preview counts match what repair then ' +
                'does" also failed:'
            )
          }
        }
        try {
          await ensureLibraryInteractive(page)
        } catch (error) {
          reportCleanupFailure(
            error,
            alreadyFailed,
            "repair preview cleanup failed:"
          )
        }
      }
    )
  })

  test("repair re-enables disabled pack mods when asked", async ({
    authenticatedApp
  }, testInfo) => {
    const { page, harness } = authenticatedApp
    let name: string | undefined
    await withCleanup(
      async () => {
        const index = await fetchMrpackIndex(MODPACK_MR_V_MID)
        name = await installModpackVersion(
          page,
          MODPACK_MR_QUERY,
          "modrinth",
          MODPACK_MR_V_MID
        )
        const { shortpath } = readInstanceByName(harness.runtimePath, name)
        const root = path.join(harness.runtimePath, "instances", shortpath)

        const status = await classifyPackinfo(root)
        const declaredPaths = new Set(index.files.map((f) => f.path))
        const modCandidates = status.pristine.filter(
          (k) => declaredPaths.has(k.slice(1)) && k.startsWith("/mods/")
        )
        const disabledKey = modCandidates[0]
        expect(
          disabledKey,
          `no pristine pack mod was available to disable in ` +
            `"${MODPACK_MR_SLUG}" — the fixture's shape must have changed; ` +
            "re-measure it"
        ).toBeDefined()

        const enabledPath = packinfoDataPath(root, disabledKey)
        await fs.promises.rename(enabledPath, `${enabledPath}.disabled`)

        await openInstance(page, name)
        await page.click(byTestId(TEST_IDS.instanceMenuTrigger))
        const menuEntry = page.locator(byTestId(TEST_IDS.instanceMenuRepair))
        await expect(
          menuEntry,
          `the repair menu entry was disabled for "${name}" — the instance ` +
            "has no modpack association"
        ).toBeEnabled()
        await menuEntry.click()

        const counts = page.locator(byTestId(TEST_IDS.repairPreviewCounts))
        await expect(
          counts,
          "the repair preview's counts block never appeared"
        ).toBeVisible()
        await expect(
          counts,
          "the preview did not count the disabled mod as disabled-kept " +
            "before the re-enable checkbox was ever ticked"
        ).toContainText(DISABLED_KEPT_PHRASE)

        // The checkbox has no native input: a click on its label toggles it.
        const advanced = page.locator(byTestId(TEST_IDS.repairAdvanced))
        await expect(advanced).toBeHidden()
        await page.click(byTestId(TEST_IDS.repairAdvancedToggle))
        await page.click(byTestId(TEST_IDS.repairReenableCheckbox))
        // Open, Advanced shortens the counts: closed, they read in full.
        await page.click(byTestId(TEST_IDS.repairAdvancedClose))
        await expect(advanced).toBeHidden()

        await expect(
          counts,
          "the preview counts never reflected the re-enable checkbox (no " +
            '"will be re-enabled" row appeared)'
        ).toContainText(RE_ENABLED_PHRASE)
        const reenabledCountsText = await counts.innerText()
        expect(
          extractCount(reenabledCountsText, RE_ENABLED_PHRASE),
          `expected 1 disabled-mod-to-re-enable in the preview counts, got ` +
            `counts text: ${JSON.stringify(reenabledCountsText)}`
        ).toBe(1)
        expect(
          reenabledCountsText,
          "the disabled-kept row is still rendered after ticking re-enable " +
            "— the mod should now count as re-enabled instead"
        ).not.toMatch(DISABLED_KEPT_PHRASE)

        await runInstallAndWait(page, name, "instance.repairModpack", () =>
          page.click(byTestId(TEST_IDS.repairModpackConfirm))
        )

        expect(
          fs.existsSync(enabledPath),
          "repair did not re-enable the disabled mod after the checkbox was ticked"
        ).toBe(true)
        expect(
          fs.existsSync(`${enabledPath}.disabled`),
          "the disabled mod's .disabled twin is still present after re-enabling"
        ).toBe(false)

        const audit = await readInstallAudit(root)
        expect(audit, "repair wrote no install audit").not.toBeNull()
        expect(
          audit!.reEnabled,
          `audit did not record re-enabling ${disabledKey}`
        ).toContain(disabledKey)
      },
      async (alreadyFailed) => {
        await attachCoreLogOnFailure(
          testInfo,
          harness.runtimePath,
          alreadyFailed
        )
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
              'cleanup for "repair re-enables disabled pack mods when asked" ' +
                "also failed:"
            )
          }
        }
        try {
          await ensureLibraryInteractive(page)
        } catch (error) {
          reportCleanupFailure(
            error,
            alreadyFailed,
            "repair preview cleanup failed:"
          )
        }
      }
    )
  })
})
