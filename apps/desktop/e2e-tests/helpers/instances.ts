import { expect, type Locator, type Page } from "@playwright/test"
import { byInstanceName, byLoader, byTestId, TEST_IDS } from "./selectors.js"
import {
  armInstallOperation,
  type InstallOperation
} from "./operationObserver.js"
export { armInstallOperation } from "./operationObserver.js"
const pendingInstalls = new WeakMap<Page, Map<string, InstallOperation>>()

import { mulberry32 } from "../versionMatrix.js"

/** The modloaders selectable from the instance-creation modal (vanilla has no key). */
export type Loader = "forge" | "neoforge" | "fabric" | "quilt"

const LOADER_VERSION_OPTION_PREFIX = "instance-creation-loader-version-option-"

/**
 * How long `readLoaderVersionOptions` waits for the loader-version trigger
 * before taking the query as settled with zero options. A real round trip to
 * meta.gdl.gg; a slower query reads the same as zero builds.
 */
const LOADER_VERSION_WAIT_TIMEOUT = 30_000

/**
 * Opens the creation modal and creates a custom instance on `version`,
 * optionally on a modloader. Without `loaderVersion`, one is picked from the
 * app's dropdown, seeded from `E2E_VERSION_SEED`, so a whole run replays
 * from the seed `globalSetup.ts` prints.
 */
export async function createInstanceViaUi(
  page: Page,
  opts: {
    name: string
    version: string
    loader?: Loader
    loaderVersion?: string
  }
): Promise<void> {
  await page.click(byTestId(TEST_IDS.addInstance))
  await page.click(byTestId(TEST_IDS.instanceCreationCustomTab))

  await page.fill(byTestId(TEST_IDS.instanceCreationName), opts.name)

  await page.click(byTestId(TEST_IDS.instanceCreationVersionTrigger))
  // Kobalte portals the option list outside the modal subtree, so this is
  // queried from the page root rather than scoped to the dialog.
  const option = page.locator(
    byTestId(`instance-creation-version-option-${opts.version}`)
  )

  // The matrix comes from Mojang's manifest, this dropdown from meta.gdl.gg,
  // and the two can differ right after a Mojang release. Check with a short
  // bound so that case fails fast with a named cause.
  const offered = await option
    .first()
    .waitFor({ state: "visible", timeout: 5_000 })
    .then(() => true)
    .catch(() => false)
  if (!offered) {
    throw new Error(
      `version "${opts.version}" is in the e2e matrix (drawn from Mojang's ` +
        "version_manifest_v2.json, launchermeta.mojang.com) but is not " +
        "offered by the instance-creation dropdown (drawn from GDL's own " +
        "meta, meta.gdl.gg, via mc.getMinecraftVersions) — the two sources " +
        "have diverged, most likely because meta has not yet ingested a " +
        "version Mojang just shipped. Not caused by the commit under test."
    )
  }
  await option.first().click()

  let selectedLoaderVersion = opts.loaderVersion
  if (opts.loader) {
    // Loader builds come from the app's own dropdown: there is no outside
    // source worth cross-checking them against.
    await page.click(byLoader(opts.loader))

    const offeredVersions = await readLoaderVersionOptions(page)
    if (offeredVersions.length === 0) {
      throw new Error(
        `${opts.loader} offered no loader-version options for Minecraft ` +
          `${opts.version} within ${LOADER_VERSION_WAIT_TIMEOUT}ms. Two ` +
          "things produce this and they are not distinguishable from here " +
          "(the query-still-in-flight and query-settled-empty DOM states " +
          "are not both anchored — see readLoaderVersionOptions): either " +
          "this loader genuinely has no build for this Minecraft version, " +
          "or the meta.gdl.gg query was simply slower than the wait this " +
          "run. Re-run before treating this as a real absence of a build."
      )
    }

    if (opts.loaderVersion && !offeredVersions.includes(opts.loaderVersion)) {
      throw new Error(
        `loader version "${opts.loaderVersion}" was requested for ` +
          `${opts.loader} on Minecraft ${opts.version}, but the dropdown ` +
          `only offers: ${offeredVersions.join(", ")}`
      )
    }

    const chosenVersion =
      opts.loaderVersion ??
      pickSeededOption(
        offeredVersions,
        deriveLoaderVersionSeed(
          resolveLoaderVersionSeed(),
          opts.loader,
          opts.version
        )
      )
    selectedLoaderVersion = chosenVersion

    // The dropdown is still open from `readLoaderVersionOptions` reading its
    // options, so this both selects and closes it.
    await page.click(
      byTestId(`${LOADER_VERSION_OPTION_PREFIX}${chosenVersion}`)
    )
  }

  const operation = armInstallOperation(page, {
    create: (input) => {
      if (typeof input !== "object" || input === null) return false
      const value = input as {
        name?: string
        version?: {
          Version?: {
            Standard?: {
              release?: string
              modloaders?: { type_: string; version: string }[]
            }
          }
        }
      }
      const version = value.version?.Version?.Standard
      return (
        value.name === opts.name &&
        version?.release === opts.version &&
        (opts.loader
          ? version.modloaders?.length === 1 &&
            version.modloaders[0].type_.toLowerCase() === opts.loader &&
            version.modloaders[0].version === selectedLoaderVersion
          : version.modloaders?.length === 0)
      )
    }
  })
  const pending =
    pendingInstalls.get(page) ?? new Map<string, InstallOperation>()
  pending.get(opts.name)?.dispose()
  pending.set(opts.name, operation)
  pendingInstalls.set(page, pending)
  try {
    await page.click(byTestId(TEST_IDS.instanceCreationSubmit))
    await expect(page.locator(byInstanceName(opts.name))).toBeVisible()
  } catch (error) {
    operation.dispose()
    pending.delete(opts.name)
    throw error
  }
}

/**
 * Reads the loader-version options offered after a modloader button was
 * clicked, or `[]` if the trigger does not mount within
 * `LOADER_VERSION_WAIT_TIMEOUT` (an empty list has no test id to wait for).
 */
export async function readLoaderVersionOptions(page: Page): Promise<string[]> {
  const trigger = page.locator(
    byTestId(TEST_IDS.instanceCreationLoaderVersionTrigger)
  )

  const populated = await trigger
    .waitFor({ state: "visible", timeout: LOADER_VERSION_WAIT_TIMEOUT })
    .then(() => true)
    .catch(() => false)
  if (!populated) return []

  // Kobalte portals the option list outside the modal subtree, like the
  // Minecraft-version dropdown, so this queries from the page root.
  await trigger.click()
  const options = page.locator(
    `[data-testid^="${LOADER_VERSION_OPTION_PREFIX}"]`
  )
  await options.first().waitFor({ state: "visible" })

  const testIds = await options.evaluateAll((elements) =>
    elements.map((el) => el.getAttribute("data-testid") ?? "")
  )
  return testIds.map(loaderVersionIdFromTestId)
}

/**
 * Strips `LOADER_VERSION_OPTION_PREFIX` off an option's `data-testid`. Pure,
 * so it is unit-testable.
 */
export function loaderVersionIdFromTestId(testId: string): string {
  if (!testId.startsWith(LOADER_VERSION_OPTION_PREFIX)) {
    throw new Error(
      `loaderVersionIdFromTestId: "${testId}" does not start with the ` +
        `expected "${LOADER_VERSION_OPTION_PREFIX}" prefix`
    )
  }
  return testId.slice(LOADER_VERSION_OPTION_PREFIX.length)
}

/**
 * Picks one of `options` from `seed` with the same mulberry32 PRNG as
 * `pickMatrix`, so the same `(options, seed)` always gives the same pick.
 */
export function pickSeededOption(options: string[], seed: number): string {
  if (options.length === 0) {
    throw new Error(
      "pickSeededOption: options is empty — there is nothing to pick a " +
        "loader version from"
    )
  }
  const draw = mulberry32(seed)()
  return options[Math.floor(draw * options.length)]
}

/**
 * Mixes a `(loader, minecraftVersion)` pair into `baseSeed`, so each
 * combination draws from its own point in the sequence instead of every list
 * landing on the same percentile. Added mod 2**32, not XORed: a small
 * human-picked seed XORed against a hash can cancel whole bit ranges.
 */
export function deriveLoaderVersionSeed(
  baseSeed: number,
  loader: string,
  minecraftVersion: string
): number {
  return ((baseSeed >>> 0) + fnv1a(`${loader}@${minecraftVersion}`)) >>> 0
}

/** FNV-1a, 32-bit. */
function fnv1a(str: string): number {
  let hash = 0x811c9dc5
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return hash >>> 0
}

/**
 * The seed loader-version picks are drawn from: `E2E_VERSION_SEED`, which
 * `globalSetup.ts` always sets before a worker starts. Throws if it is
 * missing or malformed rather than diverge from the printed replay seed.
 * Also used by `loaderInstall.spec.ts`.
 */
export function resolveLoaderVersionSeed(): number {
  const raw = process.env.E2E_VERSION_SEED
  const parsed = raw === undefined ? NaN : Number.parseInt(raw, 10)
  if (!Number.isFinite(parsed)) {
    throw new Error(
      "resolveLoaderVersionSeed: picking a loader version deterministically " +
        "requires E2E_VERSION_SEED to already be set to an integer " +
        `(globalSetup.ts sets this before any test runs) — got ${JSON.stringify(raw)}`
    )
  }
  return parsed
}

/**
 * Waits for an instance to finish installing. `inactive` is both the state
 * before preparing and after the install, so this needs a prearmed accepted
 * task with a positive outcome, or a queued/preparing tile, before waiting
 * for inactive. Creation stores its prearmed observation for the next wait;
 * mutations pass it in.
 */
export async function waitForInstallComplete(
  page: Page,
  name: string,
  opts: {
    startTimeout?: number
    installTimeout?: number
    operation?: InstallOperation
  } = {}
): Promise<void> {
  const selector = byInstanceName(name)
  const startTimeout = opts.startTimeout ?? 90_000
  // 90s + 11m stays inside the 15m test budget with room for the modal, the
  // assertions and cleanup, so this fails with its own message.
  const installTimeout = opts.installTimeout ?? 11 * 60_000

  const operation = opts.operation ?? pendingInstalls.get(page)?.get(name)
  pendingInstalls.get(page)?.delete(name)
  if (operation) {
    await operation.wait(startTimeout, installTimeout)
  } else
    // The tile must be on the page and saying so: after a version change or
    // repair the grid can mount the tile still saying "inactive" before the
    // core's state change arrives, and a missing tile is not inactive.
    await page
      .waitForFunction(
        (sel) => {
          const state = document
            .querySelector(sel)
            ?.getAttribute("data-instance-state")
          return state === "queued" || state === "preparing"
        },
        selector,
        { timeout: startTimeout }
      )
      .catch((cause) => {
        throw new Error(
          `instance "${name}" never started preparing within ${startTimeout}ms ` +
            `(state stayed "inactive" — prepareInstance likely never ran)`,
          { cause }
        )
      })

  await page
    .waitForFunction(
      (sel) =>
        document.querySelector(sel)?.getAttribute("data-instance-state") ===
        "inactive",
      selector,
      { timeout: installTimeout }
    )
    .catch((cause) => {
      throw new Error(
        `instance "${name}" did not finish installing within ${installTimeout}ms`,
        { cause }
      )
    })

  const tile = page.locator(selector)
  if ((await tile.getAttribute("data-instance-failed")) === "true") {
    const reason = await tile.getAttribute("data-instance-fail-reason")
    throw new Error(
      `instance "${name}" finished with a failed install task` +
        (reason ? `: ${reason}` : " (no cause reported)")
    )
  }
}

/** How long the core gets to report `GAME_LAUNCHED` after Play. Long, because
 *  a cold instance resolves Java and assets first. */
export const LAUNCH_TIMEOUT = 180_000

/** How long the core gets to report a new `GAME_CLOSED` after Stop. */
export const STOP_TIMEOUT = 60_000

/** Longer than the 1.2 s a tile's Stop must be held (`HOLD_TO_CONFIRM_MS`). */
const STOP_HOLD_MS = 1_500

/**
 * Stops the running game from its tile. Stop acts only when held: a click
 * just shows the hint, the game keeps running, and closing the app then
 * waits on it.
 */
export async function holdStop(
  tile: Locator,
  options: { timeout?: number } = {}
): Promise<void> {
  await tile
    .locator(byTestId(TEST_IDS.instancePlay))
    .click({ delay: STOP_HOLD_MS, ...options })
}

/**
 * A machine short of free memory gets the app's "Not enough memory" warning
 * instead of a launch (the macOS CI runners do, with about 2.3 GB free).
 * That is the app working, not the launch failing: a test goes on the way a
 * user would, with "Play anyway". Does nothing when the warning isn't open.
 */
async function passMemoryWarning(page: Page): Promise<void> {
  const playAnyway = page.locator(
    byTestId(TEST_IDS.insufficientMemoryPlayAnyway)
  )
  if (await playAnyway.isVisible().catch(() => false)) {
    await playAnyway.click().catch(() => {})
  }
}

/**
 * Clicks an instance tile's Play control and waits until the core has taken
 * the launch: the tile leaves "inactive" for its preparing state. For a test
 * that watches what happens before the game starts (a repair, a resumed
 * download) rather than the start itself, which `clickPlayAndAwaitLaunched`
 * below waits for. Goes past the memory warning as that one does.
 */
export async function clickPlay(page: Page, name: string): Promise<void> {
  const tile = page.locator(byInstanceName(name))
  await tile.locator(byTestId(TEST_IDS.instancePlay)).click()

  await expect
    .poll(
      async () => {
        const state = await tile
          .getAttribute("data-instance-state", { timeout: 1_000 })
          .catch(() => null)
        if (state === "inactive") await passMemoryWarning(page)
        // A missing tile is not a launch: null must not pass for one.
        return state != null && state !== "inactive"
      },
      {
        timeout: 30_000,
        message: `"${name}" never started preparing after Play was clicked`
      }
    )
    .toBe(true)
}

/**
 * Clicks an instance tile's Play control and waits for a new
 * `GAME_LAUNCHED` in `opts.stdout`. Counts against the count read just
 * before the click, so a second call in the same test (a relaunch) works.
 */
export async function clickPlayAndAwaitLaunched(
  page: Page,
  name: string,
  opts: { stdout: string[]; timeout?: number; message?: string }
): Promise<void> {
  const launchedCount = () => opts.stdout.join("").split("GAME_LAUNCHED").length
  const before = launchedCount()

  const tile = page.locator(byInstanceName(name))
  await tile.locator(byTestId(TEST_IDS.instancePlay)).click()

  await expect
    .poll(
      async () => {
        if (launchedCount() <= before) await passMemoryWarning(page)
        return launchedCount()
      },
      {
        timeout: opts.timeout ?? LAUNCH_TIMEOUT,
        message:
          opts.message ??
          "the core never reported GAME_LAUNCHED after Play was clicked"
      }
    )
    .toBeGreaterThan(before)
}

/** Removes an instance so the next matrix entry starts from a clean library. */
export async function deleteInstanceViaUi(
  page: Page,
  name: string,
  opts: { timeout?: number } = {}
): Promise<void> {
  // Short: this runs in a `finally`, and the delete item stays disabled while
  // an install runs, so after a failed install wait it can never succeed.
  const timeout = opts.timeout ?? 15_000

  // Deletion is on the tile's context menu.
  await page.click(byInstanceName(name), { button: "right", timeout })
  await page.click(byTestId(TEST_IDS.instanceContextDelete), { timeout })
  await page.click(byTestId(TEST_IDS.confirmInstanceDeletion), { timeout })
  await expect(page.locator(byInstanceName(name))).toHaveCount(0, { timeout })
}

/**
 * Restores an interactive library however the previous test ended. A test
 * that runs out of time is abandoned without its `finally`, which can leave
 * the creation modal open over the shared app. Closing the modal never
 * throws, so a failed test keeps its own error; the final checks do throw,
 * since the next test would hang otherwise.
 */
export async function ensureLibraryInteractive(page: Page): Promise<void> {
  const closeButton = page.locator(byTestId(TEST_IDS.modalClose)).last()
  if (await closeButton.isVisible().catch(() => false)) {
    // A real click times out on actionability here, and nothing here tests
    // the button.
    await closeButton.dispatchEvent("click")
  }

  await expect(page.locator("#overlay")).toBeHidden()
  await expect(page.locator(byTestId(TEST_IDS.libraryRoot))).toBeVisible()
}

/** Instance mutations take the id from the detail route. */
export function instanceIdFromPage(page: Page): number {
  const match = /^#\/library\/(\d+)(?:[/?]|$)/.exec(new URL(page.url()).hash)
  if (!match) throw new Error("No exact instance detail route for installation")
  return Number(match[1])
}
export async function runInstallAndWait(
  page: Page,
  name: string,
  route: "instance.changeModpack" | "instance.repairModpack",
  run: () => Promise<void>
): Promise<void> {
  const operation = armInstallOperation(page, {
    route,
    instance: instanceIdFromPage(page)
  })
  try {
    await run()
    await waitForInstallComplete(page, name, { operation })
  } finally {
    operation.dispose()
  }
}
