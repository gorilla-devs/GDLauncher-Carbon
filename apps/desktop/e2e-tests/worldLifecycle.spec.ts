import fs from "node:fs"
import path from "node:path"
import { expect, test } from "@playwright/test"
import type { ElectronApplication, Page } from "playwright"
import {
  attachCoreLogOnFailure,
  isCoreModulePresent,
  launchApp,
  relaunchApp,
  type LaunchOptions
} from "./fixtures/electronApp.js"
import { startHarness, stopHarness, type Harness } from "./fixtures/mockIdp.js"
import { completeLogin, dismissStartupModals } from "./fixtures/login.js"
import {
  createInstanceViaUi,
  waitForInstallComplete
} from "./helpers/instances.js"
import {
  ADDON_FIXTURES,
  addonDir,
  type AddonFixture
} from "./helpers/addonFixtures.js"
import { readInstanceByName } from "./helpers/versionCache.js"
import { byModRow, byTestId, TEST_IDS } from "./helpers/selectors.js"
import {
  INSTALL_TIMEOUT,
  installModIntoInstance,
  openAddonPage,
  openInstanceAddons,
  searchForMod,
  type InstalledMod
} from "./helpers/mods.js"

/**
 * Worlds install as a directory under `saves/` and have no enable or disable.
 * Delete asks first unless "don't ask again" was ticked, and a deleted world
 * stays deleted after a relaunch. Own harness, since it relaunches the app.
 */
test.describe("world addon lifecycle", () => {
  test.describe.configure({ mode: "serial" })

  const maybeFixture = ADDON_FIXTURES.find((f) => f.addonType === "worlds")
  if (!maybeFixture) {
    throw new Error(
      'worldLifecycle.spec.ts: ADDON_FIXTURES has no "worlds" entry — ' +
        "helpers/addonFixtures.ts may have changed shape"
    )
  }
  // Rebound with a non-optional type: `tsc` does not carry the guard's
  // narrowing into `installWorld`.
  const fixture: AddonFixture = maybeFixture

  const INSTANCE_NAME = "gdl-e2e-world-lifecycle"
  const MC_VERSION = "1.20.1"
  // The fastest loader to install; a world does not depend on the loader.
  const LOADER = "fabric"

  // A download in progress (carbon_net's `.__gdl_part~` suffix), as in
  // addonPlacement.spec.ts.
  const isPartFile = (name: string) => name.endsWith(".__gdl_part~")

  // How long the app's addon list is given to catch up with a file already
  // on disk, as in addonPlacement.spec.ts.
  const RECONCILIATION_WAIT = 30_000

  let harness!: Harness
  let launchOpts!: LaunchOptions
  let current!: { app: ElectronApplication; page: Page; pageErrors: Error[] }
  // `saves/` of this file's instance, set in beforeAll. A relaunch keeps it.
  let saves!: string

  /**
   * Installs a fresh copy of the world fixture into `saves/` and returns the
   * new directory's name. Ends on the instance's Addons tab once the app's own
   * list reports the world.
   */
  async function installWorld(page: Page): Promise<string> {
    const before = fs.existsSync(saves) ? fs.readdirSync(saves) : []

    await openInstanceAddons(page, INSTANCE_NAME)
    await searchForMod(page, {
      query: fixture.query,
      platform: fixture.platform,
      searchType: fixture.searchType
    })
    // `addon-install-button` is on the addon's own page, not the search results.
    await openAddonPage(page, fixture.projectId)

    // What `saves/` gained since `before`, minus a download in progress.
    const addedEntries = () =>
      (fs.existsSync(saves) ? fs.readdirSync(saves) : []).filter(
        (f) => !before.includes(f) && !isPartFile(f)
      )

    // The install button's text cannot tell when a world finishes, so the
    // disk is the signal. Wait for one new entry that is not the archive: the
    // zip is deleted only after the extraction, and under load both sit side
    // by side for a while.
    const waitForCompletion = async () => {
      await expect
        .poll(
          () => {
            const added = addedEntries()
            return (
              added.length === 1 && !added[0].toLowerCase().endsWith(".zip")
            )
          },
          {
            timeout: INSTALL_TIMEOUT,
            message:
              `installWorld: ${saves} never settled on exactly one new, ` +
              "fully-processed entry — a `.zip` still sitting beside the " +
              "extracted directory means post_process never deleted it"
          }
        )
        .toBe(true)
    }

    await installModIntoInstance(page, {
      instanceName: INSTANCE_NAME,
      waitForCompletion
    })

    const added = addedEntries()
    if (added.length !== 1) {
      throw new Error(
        `installWorld: expected exactly one new entry in ${saves} after ` +
          `install, got ${JSON.stringify(added)}`
      )
    }
    const worldName = added[0]

    // The app's list can lag the disk by several seconds after an install,
    // so poll.
    let installed: InstalledMod | undefined
    await expect
      .poll(
        async () => {
          const listed = await openInstanceAddons(page, INSTANCE_NAME)
          installed = listed.find((m) => m.filename === worldName)
          return installed !== undefined
        },
        {
          timeout: RECONCILIATION_WAIT,
          message: `installWorld: the app's own list never reported "${worldName}"`
        }
      )
      .toBe(true)
    if (installed!.addonType !== "worlds") {
      throw new Error(
        `installWorld: "${worldName}" reconciled with addonType ` +
          `"${installed!.addonType}", not "worlds"`
      )
    }

    return worldName
  }

  /**
   * Opens the instance's Worlds tab with `worldName` selected. A world is
   * not a row of the Addons list: it has its own tab, and Delete there acts
   * on the selected world.
   */
  async function openWorld(page: Page, worldName: string): Promise<void> {
    const { id } = readInstanceByName(harness.runtimePath, INSTANCE_NAME)
    await page.evaluate((hash) => {
      location.hash = hash
    }, `#/library/${id}/worlds`)
    const entry = page.locator(
      `${byTestId(TEST_IDS.worldEntry)}[data-world-name="${worldName}"]`
    )
    await expect(entry, {
      message: `the Worlds tab never listed "${worldName}"`
    }).toBeVisible({ timeout: RECONCILIATION_WAIT })
    await entry.click()
    await expect(entry).toHaveAttribute("data-selected", "true")
  }

  /** Clicks Delete for `worldName` in the Worlds tab. */
  async function clickDeleteWorld(page: Page, worldName: string) {
    await openWorld(page, worldName)
    await page.locator(byTestId(TEST_IDS.worldDelete)).click()
  }

  test.beforeAll(async () => {
    expect(isCoreModulePresent()).toBeTruthy()

    harness = await startHarness()
    launchOpts = {
      runtimePath: harness.runtimePath,
      userDataPath: harness.userDataPath,
      runId: harness.runId,
      baseApi: `${harness.mock.url}/gdl`,
      e2eAuthBase: harness.mock.url,
      e2eEntitlementKey: harness.entitlementKeyPath,
      e2eUpdateFeed: `${harness.mock.url}/updates/`
    }

    current = await launchApp(launchOpts)
    await completeLogin(current.page, harness)
    await dismissStartupModals(current.page)

    await createInstanceViaUi(current.page, {
      name: INSTANCE_NAME,
      version: MC_VERSION,
      loader: LOADER
    })
    await waitForInstallComplete(current.page, INSTANCE_NAME)

    const { shortpath } = readInstanceByName(harness.runtimePath, INSTANCE_NAME)
    const instanceDataPath = path.join(
      harness.runtimePath,
      "instances",
      shortpath,
      "instance"
    )
    saves = addonDir(instanceDataPath, "worlds")
  })

  test.afterAll(async () => {
    await current?.app.close().catch(() => {})
    if (harness) {
      await stopHarness(harness)
    }
  })

  // eslint-disable-next-line no-empty-pattern
  test.afterEach(async ({}, testInfo) => {
    await attachCoreLogOnFailure(testInfo, harness.runtimePath).catch(() => {})
  })

  test("installs a world as an extracted directory with no leftover zip", async () => {
    const worldName = await installWorld(current.page)

    const worldPath = path.join(saves, worldName)
    expect(fs.statSync(worldPath).isDirectory(), {
      message: `${worldName} must be an extracted directory, not an archive`
    }).toBe(true)
    expect(
      fs.readdirSync(saves).filter((f) => f.endsWith(".zip")),
      {
        message: "the downloaded world zip must be deleted after extraction"
      }
    ).toHaveLength(0)
  })

  test("offers no enable/disable toggle for a world", async () => {
    const { page } = current
    const worldName = fs.readdirSync(saves)[0]

    // The absence checks below would also pass on a page that never
    // rendered, so the world must be selected with its actions on screen.
    await openWorld(page, worldName)
    await expect(page.locator(byTestId(TEST_IDS.worldDelete))).toBeVisible()
    await expect(page.locator(byTestId(TEST_IDS.modRowToggle)), {
      message:
        "a world must have no enable toggle — renaming a save directory " +
        "cannot disable it, and our own scanner would re-report " +
        "<name>.disabled as a new, enabled world"
    }).toHaveCount(0)

    // The Addons list is where the toggle and the context menu's
    // Enable/Disable live, so a world must not be a row there either. The
    // list itself is on screen first, for the same reason as above.
    await openInstanceAddons(page, INSTANCE_NAME)
    await expect(page.locator(byTestId(TEST_IDS.addonsAddButton))).toBeVisible()
    await expect(page.locator(byModRow(worldName)), {
      message:
        "a world is listed among the addons, where a row can be switched " +
        "off — worlds belong to the Worlds tab only"
    }).toHaveCount(0)
  })

  test("deleting a world asks first, then removes the save for good", async () => {
    const worldName = fs.readdirSync(saves)[0]

    await clickDeleteWorld(current.page, worldName)

    const confirm = current.page.locator(
      byTestId(TEST_IDS.worldDeletionConfirm)
    )
    await expect(confirm, {
      message: "deleting a world must raise a confirmation dialog"
    }).toBeVisible()
    await confirm.click()

    await expect
      .poll(() => fs.existsSync(path.join(saves, worldName)), {
        message: "confirming must remove the save directory from disk"
      })
      .toBe(false)

    // `current` is reassigned, so every reference below (and `afterEach`'s
    // log attachment) reaches the new app rather than the closed one.
    current = await relaunchApp(current, launchOpts)
    await dismissStartupModals(current.page)

    const listed = await openInstanceAddons(current.page, INSTANCE_NAME)
    expect(
      listed.find((m) => m.filename === worldName),
      {
        message:
          "the world came back after a relaunch — its directory was never " +
          "removed and the next scan re-inserted it"
      }
    ).toBeUndefined()
  })

  test('ticking "don\'t ask again" still deletes the world and marks the warning dismissed in Settings', async () => {
    const worldName = await installWorld(current.page)

    await clickDeleteWorld(current.page, worldName)

    const confirm = current.page.locator(
      byTestId(TEST_IDS.worldDeletionConfirm)
    )
    await expect(confirm, {
      message: "deleting a world must raise a confirmation dialog"
    }).toBeVisible()

    // The test id is on a span inside `Checkbox`; a click on it reaches the
    // wrapper's handlers.
    await current.page.locator(byTestId(TEST_IDS.worldDeletionDontAsk)).click()
    await confirm.click()

    await expect
      .poll(() => fs.existsSync(path.join(saves, worldName)), {
        message:
          'confirming with "don\'t ask again" ticked must still remove the ' +
          "save directory"
      })
      .toBe(false)

    await current.page.click(byTestId(TEST_IDS.navbarSettings))
    // The test id is on the Switch's wrapper; the zero-size native input is
    // what holds `checked`.
    const warningToggle = current.page
      .locator(byTestId(TEST_IDS.settingsWorldDeletionWarning))
      .locator('input[type="checkbox"]')
    await expect(warningToggle, {
      message:
        'the Settings toggle must reflect "don\'t ask again" as dismissed ' +
        "(unchecked — General.tsx renders it checked={!dismissed})"
    }).not.toBeChecked()
  })

  test("suppresses the confirmation on the next delete, until re-enabled in Settings", async () => {
    // installWorld navigates from the library wherever `page` is.
    const worldName = await installWorld(current.page)

    // The warning was dismissed in the previous test, so no modal opens.
    const dialog = current.page.locator(byTestId(TEST_IDS.worldDeletionConfirm))
    await clickDeleteWorld(current.page, worldName)
    await expect(dialog, {
      message:
        'the confirmation dialog must not appear once "don\'t ask again" ' +
        "has been dismissed"
    }).toHaveCount(0)
    await expect
      .poll(() => fs.existsSync(path.join(saves, worldName)), {
        message:
          "a suppressed-dialog delete must still remove the save directory"
      })
      .toBe(false)

    // Re-enable the warning from Settings: the delete left `page` on the
    // instance's Worlds tab, not Settings, so this needs its own navigation.
    await current.page.click(byTestId(TEST_IDS.navbarSettings))
    // The zero-size native input cannot take a click: click the wrapper and
    // read the input with `toBeChecked()`.
    const warningWrapper = current.page.locator(
      byTestId(TEST_IDS.settingsWorldDeletionWarning)
    )
    const warningToggle = warningWrapper.locator('input[type="checkbox"]')
    await expect(warningToggle, {
      message:
        "sanity: the toggle should still read dismissed before this test " +
        "re-enables it"
    }).not.toBeChecked()
    await warningWrapper.click()
    await expect(warningToggle, {
      message: "clicking the Settings toggle must re-enable the warning"
    }).toBeChecked()

    // A fresh delete must ask again.
    const secondWorldName = await installWorld(current.page)
    await clickDeleteWorld(current.page, secondWorldName)

    const confirmAgain = current.page.locator(
      byTestId(TEST_IDS.worldDeletionConfirm)
    )
    await expect(confirmAgain, {
      message:
        "re-enabling the warning in Settings must bring the confirmation " +
        "dialog back on the next delete"
    }).toBeVisible()
    await confirmAgain.click()

    await expect
      .poll(() => fs.existsSync(path.join(saves, secondWorldName)), {
        message: "confirming must still remove the save directory"
      })
      .toBe(false)
  })
})
