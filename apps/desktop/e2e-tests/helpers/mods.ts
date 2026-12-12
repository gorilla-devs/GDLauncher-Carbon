/**
 * Finds, installs and reads back mods through the UI. Navigation is by clicks
 * only (`page.goto` reloads the renderer and loses the login). The one-click
 * install button needs `?instanceId=`, so `searchForMod` follows
 * `openInstanceAddons`.
 */

import fs from "node:fs"
import {
  expect,
  type Locator,
  type Page,
  type Request,
  type Response
} from "@playwright/test"
import { appendToError } from "../fixtures/electronApp.js"
import { rpcRoute } from "./operationObserver.js"
import {
  byAddonTypeOption,
  byAddonVersionRow,
  byInstanceName,
  byModRow,
  byTestId,
  TEST_IDS
} from "./selectors.js"

export type ModPlatform = "curseforge" | "modrinth"

/**
 * `AddonType`'s serialised form: every value `Mod.addon_type` can carry.
 * Written out here rather than imported from `addonFixtures.ts`, which
 * depends on this file.
 */
export type ModAddonType =
  | "mods"
  | "resourcepacks"
  | "shaders"
  | "datapacks"
  | "worlds"

/**
 * The fields of the `Mod` struct this helper reads from the app's
 * `instance.getInstanceMods` response. Mirrored here; this suite does not
 * import the generated bindings.
 */
export interface InstalledMod {
  id: string
  filename: string
  fileSize: number
  enabled: boolean
  /** `Mod.addon_type`: the folder the file lives in
   *  (`AddonType::get_folder_path`), not the search tab that found it. */
  addonType: ModAddonType
  curseforgeProjectId: number | null
  modrinthProjectId: string | null
  /** `modrinth.version_id`: the Modrinth version the app downloaded, as
   *  opposed to `modrinthProjectId`. `null` without a Modrinth association. */
  modrinthVersionId: string | null
  /** `curseforge.file_id`: the CurseForge file the app downloaded, as a JSON
   *  number. `null` without a CurseForge association. */
  curseforgeFileId: number | null
  /** `metadata.sha_1` from the mod file cache, `null` when the app has no
   *  metadata for the file. */
  sha1: string | null
  /** `metadata.modloaders`, lowercased. Parsed from the downloaded jar's own
   *  manifest (`fabric.mod.json`, `mods.toml`, `quilt.mod.json`), never from
   *  a platform API, so it shows which build was installed.
   *
   *  Empty until the metadata pass has parsed the jar, which can be after a
   *  fresh install; callers that need it must poll. */
  modloaders: string[]
  /** `Mod.has_update`: true once the metadata cache pass has found a newer
   *  build for the instance's Minecraft version and loader. Set
   *  asynchronously, so a fresh install reads `false` until then. */
  hasUpdate: boolean
}

interface RawModResponse {
  id: string
  filename: string
  file_size: number
  enabled: boolean
  addon_type: ModAddonType
  curseforge?: { project_id: number; file_id: number } | null
  modrinth?: { project_id: string; version_id: string } | null
  metadata?: { sha_1?: string | null; modloaders?: string[] | null } | null
  has_update: boolean
}

/** How long a live CurseForge/Modrinth search gets to return a result. A
 *  query's first hit on Modrinth can take about 30 s cold (later hits are
 *  instant), and most specs search a different mod. */
const SEARCH_RESULTS_TIMEOUT = 90_000

/** How long a mod download and install against the live CDN gets. Exported
 *  so a caller's own `waitForCompletion` can use the same bound. */
export const INSTALL_TIMEOUT = 120_000

/** How long a fresh `instance.getInstanceMods` response is awaited after
 *  opening the Addons tab. The query has no `staleTime`, so it refetches on
 *  every mount. */
const MODS_RESPONSE_TIMEOUT = 15_000

function byPrimaryButton(page: Page, text: string) {
  // The top bar's "Add Addons" button (`type="primary"`, an attribute
  // `@gd/ui`'s `Button` passes through) is there whether or not the list is
  // empty; the empty-list fallback adds a secondary button with the same name.
  return page.locator(`button[type="primary"]`, { hasText: text })
}

/**
 * Returns to `/library` from anywhere through the navbar logo
 * (`TEST_IDS.navbarLogo`).
 */
async function goToLibrary(page: Page): Promise<void> {
  await page.click(byTestId(TEST_IDS.navbarLogo))
  await expect(page.locator(byTestId(TEST_IDS.libraryRoot))).toBeVisible()
}

/**
 * Opens `instanceName`'s Addons tab and returns its mod list, read from the
 * `instance.getInstanceMods` response rather than the DOM.
 */
export async function openInstanceAddons(
  page: Page,
  instanceName: string
): Promise<InstalledMod[]> {
  await goToLibrary(page)
  await page.click(byInstanceName(instanceName))

  // A response whose body cannot be read is skipped for the next one. The app
  // aborts an in-flight `getInstanceMods` fetch whenever the core invalidates
  // the query again, which happens several times right after an install; the
  // aborted response has no body ("No data found for resource with given
  // identifier"), and the request that replaced it carries the list.
  const read: { body?: RspcEnvelope } = {}
  const modsResponsePromise = page
    .waitForResponse(
      async (r) => {
        if (!r.url().includes("instance.getInstanceMods")) return false
        try {
          read.body = (await r.json()) as RspcEnvelope
          return true
        } catch {
          return false
        }
      },
      { timeout: MODS_RESPONSE_TIMEOUT }
    )
    .catch((cause) => {
      throw new Error(
        `openInstanceAddons: no readable instance.getInstanceMods response ` +
          `observed after opening "${instanceName}"'s Addons tab within ` +
          `${MODS_RESPONSE_TIMEOUT}ms`,
        { cause }
      )
    })

  await page.getByRole("tab", { name: "Addons" }).click()

  await modsResponsePromise
  const body = read.body
  if (!body) {
    throw new Error(
      `openInstanceAddons: the instance.getInstanceMods response for ` +
        `"${instanceName}" was matched but its body was never read`
    )
  }
  if (body.result?.type === "error") {
    throw new Error(
      `openInstanceAddons: instance.getInstanceMods returned an rspc error ` +
        `for "${instanceName}": ${JSON.stringify(body.result.data)}`
    )
  }
  const mods = body.result?.data as RawModResponse[] | undefined
  if (!Array.isArray(mods)) {
    throw new Error(
      `openInstanceAddons: instance.getInstanceMods response for ` +
        `"${instanceName}" has no result.data array (got ` +
        `${JSON.stringify(body)})`
    )
  }

  // The tab finished rendering, not just the request.
  await expect(byPrimaryButton(page, "Add Addons")).toBeVisible()

  return mods.map(toInstalledMod)
}

function toInstalledMod(m: RawModResponse): InstalledMod {
  return {
    id: m.id,
    filename: m.filename,
    fileSize: m.file_size,
    enabled: m.enabled,
    addonType: m.addon_type,
    curseforgeProjectId: m.curseforge?.project_id ?? null,
    modrinthProjectId: m.modrinth?.project_id ?? null,
    modrinthVersionId: m.modrinth?.version_id ?? null,
    curseforgeFileId: m.curseforge?.file_id ?? null,
    sha1: m.metadata?.sha_1 ?? null,
    modloaders: (m.metadata?.modloaders ?? []).map((l) => l.toLowerCase()),
    hasUpdate: m.has_update
  }
}

/** How long `dismissSearchOnboardingTip` waits for the spotlight overlay
 *  before taking the tip as already seen. The tip opens after a 200 ms
 *  delay. */
export const ONBOARDING_TIP_WAIT = 1_000

/**
 * Dismisses the search syntax tip with Escape if a click in the search bar
 * opened it within `ONBOARDING_TIP_WAIT`. It has no test id, so its backdrop
 * is matched by class.
 */
export async function dismissSearchOnboardingTip(page: Page): Promise<void> {
  const overlay = page.locator("div.fixed.inset-0.z-99999").first()
  const appeared = await overlay
    .waitFor({ state: "visible", timeout: ONBOARDING_TIP_WAIT })
    .then(() => true)
    .catch(() => false)
  if (!appeared) return

  await page.keyboard.press("Escape")
  await overlay.waitFor({ state: "hidden", timeout: 5_000 })
}

/**
 * From an instance's Addons tab (right after `openInstanceAddons`), clicks
 * "Add Addons", selects `platform`, optionally switches the content type to
 * `opts.searchType` (a `FEUnifiedSearchType` such as `"resourcePack"`), and
 * searches for `query`, waiting for at least one live result.
 */
export async function searchForMod(
  page: Page,
  opts: { platform: ModPlatform; query: string; searchType?: string }
): Promise<void> {
  await byPrimaryButton(page, "Add Addons").click()

  // "Add Addons" opens `/search/mod` for a modded instance and
  // `/search/shader` otherwise, read from `getInstanceDetails`, which can
  // still be loading on a cold app. Check where it landed, since searching the
  // wrong catalogue fails much later as a missing result row. Polled: until
  // the navigation lands the URL is still the Addons tab; only a final
  // `/search/shader` is a failure.
  await expect
    .poll(() => page.url(), {
      message:
        `searchForMod: "Add Addons" did not land on the mods search route ` +
        `(/search/mod). A received /search/shader means ` +
        `Addons/index.tsx defaultSearchType sent this modded instance to ` +
        `the shaders catalogue (its still-loading-instance fallback ` +
        `regressed); a received /library/<id>/addons means the click never ` +
        `navigated`
    })
    .toMatch(/#\/search\/mod(?:[?/]|$)/)

  if (opts.searchType && opts.searchType !== "mod") {
    // Switching `AddonTypeDropdown` is the only way to another catalogue. Its
    // trigger is inside the onboarding tip's wrapper, so the click can open
    // the tip.
    await page.click(byTestId(TEST_IDS.addonTypeDropdownTrigger))

    const option = page.locator(byAddonTypeOption(opts.searchType))
    await expect(option, {
      message:
        `searchForMod: "${opts.searchType}" is not offered by ` +
        "AddonTypeDropdown for this search — allowedAddonTypes " +
        "(utils/platformSearch.ts) may have changed which types an " +
        "instance-scoped search offers"
    }).toBeVisible()
    await option.click()

    // Dismiss after the option click, so the Escape cannot close the
    // dropdown first.
    await dismissSearchOnboardingTip(page)

    await expect
      .poll(() => page.url(), {
        message:
          `searchForMod: choosing "${opts.searchType}" in AddonTypeDropdown ` +
          "did not navigate the search page's URL to match"
      })
      .toMatch(new RegExp(`#/search/${opts.searchType}(?:[?/]|$)`))
  }

  const platformTestId =
    opts.platform === "curseforge"
      ? TEST_IDS.searchPlatformCurseforge
      : TEST_IDS.searchPlatformModrinth
  const platformWrapper = page.locator(byTestId(platformTestId))
  // The click goes to the wrapper, but the radio inside it has a real
  // `checked` state. Read it first: the filter toggles (clicking the current
  // platform clears it), and its state survives every trip back to search.
  const platformRadio = platformWrapper.locator('input[type="radio"]')
  if (!(await platformRadio.isChecked())) {
    await platformWrapper.click()
  }
  await expect(platformRadio, {
    message:
      `searchForMod: platform filter is not selecting "${opts.platform}" ` +
      "after searchForMod's set-not-toggle click — a regression here would " +
      "otherwise search unfiltered (or the wrong platform) with nothing " +
      "failing loudly"
  }).toBeChecked()

  // Rows on screen right after the fill can belong to an earlier query: the
  // list follows `debouncedSearchQuery()` (500 ms, leading and trailing), so
  // the filled text is sent 500 ms later. A row of the old list was once
  // clicked just as the list changed, landing on the new row's Download
  // button. Wait for the filled query's own search to finish.
  const ownSearch = page
    .waitForEvent("requestfinished", {
      predicate: (r) => isSearchRequestFor(r.url(), opts.query, opts.platform),
      timeout: SEARCH_RESULTS_TIMEOUT
    })
    .catch((cause) => {
      throw new Error(
        `searchForMod: no ${opts.platform} search for "${opts.query}" ` +
          `finished within ${SEARCH_RESULTS_TIMEOUT}ms of filling the ` +
          "search input",
        { cause }
      )
    })
  // Handled here so a failing fill does not also leave this rejection
  // unhandled; the await below still throws it.
  ownSearch.catch(() => {})

  await page.fill(byTestId(TEST_IDS.searchInput), opts.query)
  await ownSearch

  const firstResult = page.locator(byTestId(TEST_IDS.searchResultRow)).first()
  const found = await firstResult
    .waitFor({ state: "visible", timeout: SEARCH_RESULTS_TIMEOUT })
    .then(() => true)
    .catch(() => false)
  if (!found) {
    throw new Error(
      `searchForMod: "${opts.query}" on ${opts.platform} returned no ` +
        `search-result-row within ${SEARCH_RESULTS_TIMEOUT}ms`
    )
  }
}

/**
 * Where the row helpers click a search result row: its icon, the first
 * `<img>` in the row, at the left edge. The row's Download button sits at the
 * other end, but during its hover slide-in it is invisible and clickable
 * further left, which on a narrow window can reach the row's centre. A click
 * the button takes installs instead of opening the page.
 */
export function searchRowIcon(row: Locator): Locator {
  return row.locator("img").first()
}

/**
 * What lies under a click on `target` inside `row`, as one line for an error
 * message: the click point, the element found there and the boxes of the row
 * and its buttons. Taken before the click, since a click the Download button
 * takes can remove the row. Never throws.
 */
export async function describeSearchRowClick(
  row: Locator,
  target: Locator
): Promise<string> {
  try {
    const box = await target.boundingBox({ timeout: 2_000 })
    if (!box) return "the clicked element has no box"
    const point = {
      x: Math.round(box.x + box.width / 2),
      y: Math.round(box.y + box.height / 2)
    }
    const seen = await row.evaluate(
      (el, at) => {
        const rect = (e: Element) => {
          const r = e.getBoundingClientRect()
          return {
            x: Math.round(r.x),
            y: Math.round(r.y),
            width: Math.round(r.width),
            height: Math.round(r.height)
          }
        }
        const hit = document.elementFromPoint(at.x, at.y)
        return {
          elementAtPoint: hit && {
            tag: hit.tagName.toLowerCase(),
            testId: hit.getAttribute("data-testid"),
            classes: hit.getAttribute("class"),
            insideRow: el.contains(hit)
          },
          row: rect(el),
          buttons: Array.from(el.querySelectorAll("button"), (button) => ({
            text: button.textContent?.trim() ?? "",
            ...rect(button)
          }))
        }
      },
      point,
      { timeout: 2_000 }
    )
    return JSON.stringify({ clickPoint: point, ...seen })
  } catch (error) {
    return `unavailable (${error instanceof Error ? error.message : String(error)})`
  }
}

/** Covers the row's 100ms hover transition, with room for a slow frame. */
const HOVER_SETTLE_MS = 300

/**
 * Opens the addon page for `identifier`, the platform's project id (stable,
 * unlike a build's filename), from the current search results.
 */
export async function openAddonPage(
  page: Page,
  identifier: string
): Promise<void> {
  const row = page.locator(
    `${byTestId(TEST_IDS.searchResultRow)}[data-project-id="${identifier}"]`
  )
  await expect(row).toBeVisible({ timeout: SEARCH_RESULTS_TIMEOUT })
  // Click the icon, away from the Download button (see `searchRowIcon`),
  // after hovering and letting the row's hover lift settle.
  const icon = searchRowIcon(row)
  await icon.hover()
  await page.waitForTimeout(HOVER_SETTLE_MS)
  const clickTarget = await describeSearchRowClick(row, icon)
  await icon.click()
  await expect(page.locator(byTestId(TEST_IDS.addonInstallButton)))
    .toBeVisible()
    .catch(async (error: unknown) => {
      // The row's Download button installs instead of opening the page; its
      // label tells that apart from a click that did nothing.
      const rowButtons = await row
        .locator("button")
        .allInnerTexts()
        .catch(() => [] as string[])
      throw new Error(
        `openAddonPage: no addon install button after clicking the search ` +
          `row of ${identifier}; the page is on ${page.url()} and that ` +
          `row's own buttons read ${JSON.stringify(rowButtons)} ` +
          `("Downloaded" or an empty, busy label means the click hit the ` +
          `row's Download button and installed the addon). Just before ` +
          `the click: ${clickTarget}`,
        { cause: error }
      )
    })
}

/** Whether `url` is the app's `modplatforms.unifiedSearch` request for
 *  `query` on `platform` (input sent as `?input=<encoded JSON>`). */
export function isSearchRequestFor(
  url: string,
  query: string,
  platform: ModPlatform
): boolean {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return false
  }
  if (parsed.pathname !== "/rspc/modplatforms.unifiedSearch") return false
  const raw = parsed.searchParams.get("input")
  if (raw === null) return false
  let input: unknown
  try {
    input = JSON.parse(raw)
  } catch {
    return false
  }
  if (typeof input !== "object" || input === null) return false
  const fields = input as Record<string, unknown>
  return fields.searchQuery === query && fields.searchApi === platform
}

/** How long the `ShaderLoaderSetup` wizard's "Continue anyway" gets to show.
 *  Raced against the install's completion (see `installModIntoInstance`), so
 *  it only bounds the listener. The wizard opens after an
 *  `instance.checkShaderRequirements` round trip. */
const SHADER_WIZARD_WAIT = 5_000

/** How long one read straight from the core may take. These reads only
 *  explain a failure, so a hung core must not hide it behind the test's own
 *  timeout. */
const CORE_READ_TIMEOUT = 10_000

/** Where the renderer reaches the core, and the token it sends. */
interface CoreAddress {
  origin: string
  token: string
}

/** The core's address as the renderer holds it (`window.getCoreModule()`). */
async function coreAddressOf(page: Page): Promise<CoreAddress> {
  const core = await page.evaluate(async () => {
    const module = await window.getCoreModule()
    return module.type === "success"
      ? { port: module.port, apiToken: module.apiToken }
      : null
  })
  if (!core) throw new Error("the core never reported READY")
  return { origin: `http://127.0.0.1:${core.port}`, token: core.apiToken }
}

/** Reads the rspc query `key` straight from the core, past the renderer and
 *  its query cache, sent the way `rspcFetch` sends a query. */
async function readCore(
  page: Page,
  core: CoreAddress,
  key: string,
  input: unknown
): Promise<unknown> {
  const response = await page.request.get(
    `${core.origin}/rspc/${key}?input=${encodeURIComponent(JSON.stringify(input))}`,
    { headers: { "x-api-token": core.token }, timeout: CORE_READ_TIMEOUT }
  )
  const body = (await response.json().catch(() => null)) as RspcEnvelope | null
  if (body?.result?.type !== "response") {
    throw new Error(
      `${key} answered HTTP ${response.status()}: ${JSON.stringify(body)}`
    )
  }
  return body.result.data
}

async function readInstanceMods(
  page: Page,
  core: CoreAddress,
  instanceId: number
): Promise<InstalledMod[]> {
  const mods = await readCore(
    page,
    core,
    "instance.getInstanceMods",
    instanceId
  )
  if (!Array.isArray(mods)) {
    throw new Error(
      `instance.getInstanceMods for instance ${instanceId} returned ` +
        JSON.stringify(mods)
    )
  }
  return (mods as RawModResponse[]).map(toInstalledMod)
}

/** The addon an addon page installs and the instance it installs into. */
export interface AddonPageTarget {
  projectId: string
  platform: ModPlatform
  instanceId: number
}

/** Reads `AddonPageTarget` off the addon page's hash route,
 *  `#/addon/:id/:platform[/<tab>]?instanceId=<id>`. Undefined anywhere
 *  else. */
export function addonPageTarget(url: string): AddonPageTarget | undefined {
  try {
    // Everything after `#`, query included, is the app's own route.
    const route = new URL(new URL(url).hash.slice(1), "http://route")
    const [, section, projectId, platform] = route.pathname.split("/")
    const instanceId = Number(route.searchParams.get("instanceId"))
    if (
      section !== "addon" ||
      !projectId ||
      (platform !== "modrinth" && platform !== "curseforge") ||
      !Number.isInteger(instanceId) ||
      instanceId <= 0
    ) {
      return undefined
    }
    return { projectId, platform, instanceId }
  } catch {
    return undefined
  }
}

const PLATFORM_NAMES: Record<ModPlatform, string> = {
  modrinth: "Modrinth",
  curseforge: "CurseForge"
}

/** `mod`'s project and version on `platform`, as strings, the way
 *  `findInstalledAddon` (`utils/installedAddon.ts`) compares them. */
function platformIdentity(mod: InstalledMod, platform: ModPlatform) {
  return platform === "modrinth"
    ? { project: mod.modrinthProjectId, version: mod.modrinthVersionId }
    : {
        project: mod.curseforgeProjectId?.toString() ?? null,
        version: mod.curseforgeFileId?.toString() ?? null
      }
}

/**
 * Says why an install button never read "Downloaded": the file did not land,
 * or it landed without the addon's platform identity (a missed hash lookup),
 * which looks the same on the button.
 */
export function explainNotDownloaded(
  target: AddonPageTarget,
  before: InstalledMod[] | undefined,
  after: InstalledMod[],
  versionId?: string
): string {
  const platform = PLATFORM_NAMES[target.platform]
  const identity = (mod: InstalledMod) => platformIdentity(mod, target.platform)
  const names = (mods: InstalledMod[]) =>
    mods.map((mod) => `"${mod.filename}"`).join(", ")
  const describe = (mods: InstalledMod[]) =>
    mods
      .map((mod) => {
        const { project, version } = identity(mod)
        return project === null
          ? `"${mod.filename}" (no ${platform} identity)`
          : `"${mod.filename}" (${platform} project ${project} version ${version})`
      })
      .join(", ")
  const wanted =
    `${platform} project ${target.projectId}` +
    (versionId ? ` version ${versionId}` : "")

  const ofProject = after.filter(
    (mod) => identity(mod).project === target.projectId
  )
  const own = ofProject.filter(
    (mod) => !versionId || identity(mod).version === versionId
  )
  if (own.length > 0) {
    return (
      `The file ${names(own)} is installed as ${wanted}, yet the button ` +
      'never read "Downloaded".'
    )
  }

  const known = before && new Set(before.map((mod) => mod.filename))
  const added = known ? after.filter((mod) => !known.has(mod.filename)) : after
  const anonymous = added.filter((mod) => identity(mod).project === null)
  if (anonymous.length > 0) {
    return (
      `The file ${names(anonymous)} is installed but has no ${platform} ` +
      `identity, so nothing ties it to ${wanted}.` +
      (known
        ? ""
        : " The mods before the click could not be read, so it may be " +
          "older than this install.")
    )
  }

  let message =
    `The file is not installed: instance ${target.instanceId} lists no ` +
    `new file for ${wanted}.`
  if (ofProject.length > 0) {
    message += ` Listed for that project: ${describe(ofProject)}.`
  }
  if (known && added.length > 0) {
    message += ` Added since the click: ${describe(added)}.`
  }
  const anonymousBefore = (before ?? []).filter(
    (mod) => identity(mod).project === null
  )
  if (anonymousBefore.length > 0) {
    // An earlier test's file whose lookup missed survives its cleanup, which
    // matches by identity, and an install of the same file then adds nothing.
    message +=
      ` Already there before the click with no ${platform} identity: ` +
      `${names(anonymousBefore)}.`
  }
  return message
}

/**
 * Returns a wait for `button` to read "Downloaded". Call it before the click:
 * it lists the mods first so a timeout can be explained (`explainNotDownloaded`).
 */
async function armDownloadedWait(
  page: Page,
  button: Locator,
  message: string,
  timeout: number,
  versionId?: string
): Promise<() => Promise<void>> {
  const url = page.url()
  const target = addonPageTarget(url)
  let core: CoreAddress | undefined
  let before: InstalledMod[] | undefined
  if (target) {
    try {
      core = await coreAddressOf(page)
      before = await readInstanceMods(page, core, target.instanceId)
    } catch {
      // The list after the wait still tells the cases apart.
    }
  }

  const explain = async (): Promise<string> => {
    if (!target) {
      return `The page URL ${url} names no addon and instance, so the instance's mods were not checked.`
    }
    try {
      core ??= await coreAddressOf(page)
      const after = await readInstanceMods(page, core, target.instanceId)
      return explainNotDownloaded(target, before, after, versionId)
    } catch (error) {
      return (
        `instance.getInstanceMods for instance ${target.instanceId} could ` +
        `not be read to say whether the file is installed: ${String(error)}`
      )
    }
  }

  return () =>
    expect(button, { message })
      .toHaveText(/downloaded/i, { timeout })
      .catch(async (error: unknown) => {
        throw appendToError(error, await explain())
      })
}

/**
 * Clicks the addon page's install button and waits for success. A shader
 * install without Iris or Oculus answers the setup wizard with "Continue
 * anyway". A world never reads "Downloaded", so its caller passes
 * `opts.waitForCompletion` to check the disk.
 */
export async function installModIntoInstance(
  page: Page,
  opts: {
    instanceName: string
    waitForCompletion?: () => Promise<void>
    assertLoadingVisible?: boolean
  }
): Promise<void> {
  const installButton = page.locator(byTestId(TEST_IDS.addonInstallButton))
  await expect(installButton).toBeVisible()
  await expect(installButton, {
    message:
      `installModIntoInstance: install button for "${opts.instanceName}" ` +
      'already read "Downloaded" before this function clicked it — the mod ' +
      "is already installed (likely a leftover from a previous test's " +
      "failed cleanup), so a real install here cannot be proven"
  }).not.toHaveText(/downloaded/i)

  // Armed before the click: it lists the instance's mods first, so a button
  // that never reads "Downloaded" can say which file was added.
  const waitForCompletion =
    opts.waitForCompletion ??
    (await armDownloadedWait(
      page,
      installButton,
      `installModIntoInstance: install button for "${opts.instanceName}" ` +
        `never reported success (expected its text to read "Downloaded")`,
      INSTALL_TIMEOUT
    ))

  await installButton.click()

  if (opts.assertLoadingVisible) {
    await expect(installButton.locator("svg.animate-spin"), {
      message:
        `installModIntoInstance: the loading spinner never appeared on ` +
        `"${opts.instanceName}"'s install button after the click — the ` +
        "button's own visible-loading state (Spinner/@gd/ui, driven by " +
        "ModDownloadButton's `loading` signal) never showed"
    }).toBeVisible({ timeout: 10_000 })
  }

  const continueAnyway = page.locator(
    byTestId(TEST_IDS.shaderLoaderContinueAnyway)
  )

  // Started before the race: an install with the wizard resumes this same
  // wait after "Continue anyway".
  const completion: Promise<void> = waitForCompletion()

  // Resolves only when the wizard shows. If it never does, it stays pending,
  // so only `completion` can end the race.
  const wizardAppeared = new Promise<"wizard">((resolve) => {
    continueAnyway
      .waitFor({ state: "visible", timeout: SHADER_WIZARD_WAIT })
      .then(() => resolve("wizard"))
      .catch(() => {
        /* never appeared: `completion` decides */
      })
  })

  const winner = await Promise.race([
    wizardAppeared,
    completion.then(() => "completed" as const)
  ])

  if (winner === "wizard") {
    await continueAnyway.click()
    await completion
  }
}

/** The envelope every rspc response shares. */
interface RspcEnvelope {
  result?: { type?: string; data?: unknown }
}

/** How long `instance.enableMod`, `disableMod` or `deleteMod` gets to answer.
 *  Each renames or unlinks the file before returning, so this bounds local
 *  work, not a download. */
const LIFECYCLE_MUTATION_TIMEOUT = 15_000
const ROW_TIMEOUT = 30_000

/**
 * Awaits `mutationName`'s rspc response (call before triggering the action)
 * and throws on an rspc error. Callers read the result from a fresh
 * `openInstanceAddons`.
 */
async function awaitMutationOk(
  page: Page,
  mutationName: string,
  timeout: number
): Promise<void> {
  const response = await page
    .waitForResponse((r) => r.url().includes(mutationName), { timeout })
    .catch((cause) => {
      throw new Error(
        `awaitMutationOk: no ${mutationName} response observed within ${timeout}ms`,
        { cause }
      )
    })

  const body = (await response.json()) as RspcEnvelope
  if (body.result?.type === "error") {
    throw new Error(
      `awaitMutationOk: ${mutationName} returned an rspc error: ` +
        JSON.stringify(body.result.data)
    )
  }
}

/**
 * Toggles `filename`'s enabled state from the instance's Addons tab (must
 * already be there). Waits on the `instance.enableMod`/`disableMod`
 * response: the switch flips optimistically before the rename happens.
 */
export async function toggleModEnabled(
  page: Page,
  filename: string,
  enabled: boolean
): Promise<void> {
  const mutationName = enabled ? "instance.enableMod" : "instance.disableMod"
  const responsePromise = awaitMutationOk(
    page,
    mutationName,
    LIFECYCLE_MUTATION_TIMEOUT
  )

  const row = page.locator(byModRow(filename))
  await row.locator(byTestId(TEST_IDS.modRowToggle)).click()

  await responsePromise
}

/**
 * Deletes `filename` through its row's delete control on the Addons tab and
 * waits for the `instance.deleteMod` response; the row is removed
 * optimistically before the file is.
 */
export async function deleteModViaUi(
  page: Page,
  filename: string
): Promise<void> {
  const row = page.locator(byModRow(filename))
  // Name what the tab showed if the row never renders. The deleteMod wait
  // starts only once the row is there, so its shorter timeout cannot fire
  // before this report.
  await row
    .waitFor({ state: "visible", timeout: ROW_TIMEOUT })
    .catch(async (error: unknown) => {
      const shown = await page
        .locator(byTestId(TEST_IDS.modRow))
        .evaluateAll((rows) =>
          rows.map((r) => r.getAttribute("data-mod-filename"))
        )
      throw new Error(
        `the row of ${filename} did not render within ${ROW_TIMEOUT} ms on ` +
          `${page.url()}; rows shown: ${JSON.stringify(shown)}`,
        { cause: error }
      )
    })
  const responsePromise = awaitMutationOk(
    page,
    "instance.deleteMod",
    LIFECYCLE_MUTATION_TIMEOUT
  )
  await row.locator(byTestId(TEST_IDS.modRowDelete)).click()

  await responsePromise
  await expect(row).toHaveCount(0)
}

/**
 * Deletes the mod `matches` finds through the UI and checks that neither it
 * nor its `.disabled` variant is left on disk. Does nothing if none matches.
 */
export async function cleanupInstalledMod(
  page: Page,
  instanceName: string,
  modsDir: string,
  matches: (mod: InstalledMod) => boolean,
  label: string
): Promise<void> {
  const mods = await openInstanceAddons(page, instanceName)
  const toRemove = mods.find(matches)
  if (!toRemove) return

  await deleteModViaUi(page, toRemove.filename)

  const remaining = fs.existsSync(modsDir) ? fs.readdirSync(modsDir) : []
  const leftoverName = remaining.find(
    (name) =>
      name === toRemove.filename || name === `${toRemove.filename}.disabled`
  )
  if (leftoverName) {
    throw new Error(
      `${label}: deleted "${toRemove.filename}" via the UI but "${leftoverName}" ` +
        `is still present in ${modsDir} — the shared instance was not ` +
        "returned to a clean state"
    )
  }
}

/** A version listed on an addon's Versions tab, read from the platform's
 *  rspc response rather than the rendered date text. */
export interface AddonVersionSummary {
  /** Modrinth version id: what `ModDownloadButton`'s `fileId` installs and
   *  `byAddonVersionRow` matches. */
  fileId: string
  /** ISO 8601 (Modrinth `date_published`, as sent). */
  datePublished: string
}

/** How long the Versions tab gets to answer with the project's versions.
 *  Shorter than `SEARCH_RESULTS_TIMEOUT`: `getProjectVersions` is a plain
 *  read, not the search layer that can be slow cold. Measure before raising
 *  it. */
const VERSIONS_RESPONSE_TIMEOUT = 30_000

/**
 * Runs `opts.run` and returns the responses matching `matcher` once none has
 * arrived for `SETTLE_WINDOW`: the list can be refetched after the first one.
 */
export async function settleOnScopedResponses(
  page: Page,
  matcher: (response: Response) => boolean,
  opts: { timeout: number; run: () => Promise<void> }
): Promise<Response[]> {
  const SETTLE_WINDOW = 1_000
  const POLL_INTERVAL_MS = 250

  const matched: Response[] = []
  const onResponse = (r: Response) => {
    if (matcher(r)) matched.push(r)
  }
  page.on("response", onResponse)

  try {
    await opts.run()

    const deadline = Date.now() + opts.timeout
    let lastCount = 0
    let stableSince: number | null = null
    while (Date.now() < deadline) {
      if (matched.length !== lastCount) {
        lastCount = matched.length
        stableSince = Date.now()
      } else if (
        lastCount > 0 &&
        stableSince !== null &&
        Date.now() - stableSince >= SETTLE_WINDOW
      ) {
        break
      }
      await page.waitForTimeout(POLL_INTERVAL_MS)
    }
  } finally {
    page.off("response", onResponse)
  }

  return matched
}

/**
 * Opens the Versions tab and returns the project's Modrinth versions from the
 * `getProjectVersions` response scoped to the instance's `game_version`.
 * Modrinth only: CurseForge's list is paginated.
 */
export async function openAddonVersions(
  page: Page,
  opts: { gameVersion?: string } = {}
): Promise<AddonVersionSummary[]> {
  const rows = page.locator(byTestId(TEST_IDS.addonVersionRow))

  await page.getByRole("tab", { name: "Versions" }).click()
  await expect(rows.first(), {
    message: `openAddonVersions: no "${TEST_IDS.addonVersionRow}" row ever mounted`
  }).toBeVisible({ timeout: VERSIONS_RESPONSE_TIMEOUT })

  const readRows = () =>
    rows.evaluateAll((nodes) =>
      nodes.map((n) => ({
        fileId: n.getAttribute("data-file-id") ?? "",
        datePublished: n.getAttribute("data-date-published") ?? "",
        gameVersions: (n.getAttribute("data-game-versions") ?? "")
          .split(",")
          .filter(Boolean)
      }))
    )

  // Let the rows stop changing before reading them: the first render can be
  // replaced when the scoped answer arrives, and a click on an outgoing row
  // fails as `<html> intercepts pointer events`. Waits on the rows, so it
  // also holds when a warm cache sends no request.
  const ROWS_SETTLE_MS = 1_000
  const deadline = Date.now() + VERSIONS_RESPONSE_TIMEOUT
  let rendered = await readRows()
  let signature = JSON.stringify(rendered.map((v) => v.fileId))
  let stableSince = Date.now()

  while (Date.now() < deadline) {
    await page.waitForTimeout(250)
    const next = await readRows()
    const nextSignature = JSON.stringify(next.map((v) => v.fileId))

    if (nextSignature !== signature) {
      signature = nextSignature
      rendered = next
      stableSince = Date.now()
      continue
    }

    rendered = next
    if (Date.now() - stableSince >= ROWS_SETTLE_MS) break
  }

  if (rendered.length === 0) {
    throw new Error(
      "openAddonVersions: the Versions tab rendered no version rows at all"
    )
  }

  // The rows on screen must be this instance's: a row for another Minecraft
  // version means an unscoped list or another instance's cache entry.
  const declared = rendered.filter((v) => v.gameVersions.length > 0)

  if (opts.gameVersion) {
    const foreign = declared.filter(
      (v) => !v.gameVersions.includes(opts.gameVersion!)
    )
    if (foreign.length > 0) {
      throw new Error(
        `openAddonVersions: ${foreign.length} of ${rendered.length} rendered ` +
          `version rows are not scoped to the instance's Minecraft version ` +
          `(${opts.gameVersion}) — the list on screen belongs to a different ` +
          `scope: ${JSON.stringify(foreign.slice(0, 3))}`
      )
    }
  } else if (declared.length > 1) {
    // Without the instance's version to compare, every row of the scoped list
    // still shares at least one Minecraft version; the project's whole
    // history does not.
    const shared = declared
      .map((v) => v.gameVersions)
      .reduce((acc, next) => acc.filter((g) => next.includes(g)))

    if (shared.length === 0) {
      const spread = [...new Set(declared.flatMap((v) => v.gameVersions))]
      throw new Error(
        `openAddonVersions: the ${rendered.length} rendered version rows ` +
          "share no common Minecraft version, so the list on screen is not " +
          "scoped to one instance — it spans " +
          `${spread.length} versions: ${JSON.stringify(spread.slice(0, 8))}`
      )
    }
  }

  const missingDate = rendered.filter((v) => !v.datePublished)
  if (missingDate.length > 0) {
    throw new Error(
      `openAddonVersions: ${missingDate.length} rendered row(s) carry no ` +
        "data-date-published, so version ordering cannot be established"
    )
  }

  return rendered.map((v) => ({
    fileId: v.fileId,
    datePublished: v.datePublished
  }))
}

/**
 * Picks the second-newest of `versions` by `datePublished`, so the update
 * test has a newer build to move to.
 */
export function pickOlderVersion(
  versions: AddonVersionSummary[]
): AddonVersionSummary {
  if (versions.length < 2) {
    throw new Error(
      `pickOlderVersion: need at least 2 versions to pick a deliberately ` +
        `older one with a newer one available, got ${versions.length}`
    )
  }
  const sorted = [...versions].sort(
    (a, b) => Date.parse(b.datePublished) - Date.parse(a.datePublished)
  )
  return sorted[1]
}

/** How long one scroll step gets to mount rows or load another page. Short,
 *  since it is paid up to `maxSteps` times. */
const VERSION_PAGE_SETTLE = 200

/** How long a scroll that hit the bottom waits for the next page before
 *  taking the list as ended. Paid once per real end of list, so sized for a
 *  round trip: CurseForge pages 20 versions at a time through the backend. */
const VERSION_PAGE_LOAD_TIMEOUT = 15_000

/** How long a mounted row gets to become visible after the scroll. */
const VERSION_ROW_TIMEOUT = 5_000

/** How long the container lookup tolerates zero mounted rows: the infinite
 *  query can briefly remount every row between two lookups. */
const CONTAINER_LOOKUP_RETRY_WINDOW = 2_000

/**
 * Waits for the Versions list to grow past `previousScrollHeight`. False after
 * `VERSION_PAGE_LOAD_TIMEOUT`, the only sign the list has ended.
 */
async function waitForListGrowth(
  page: Page,
  previousScrollHeight: number
): Promise<boolean> {
  const deadline = Date.now() + VERSION_PAGE_LOAD_TIMEOUT

  while (Date.now() < deadline) {
    await page.waitForTimeout(VERSION_PAGE_SETTLE)

    const scrollHeight = await page.evaluate(() => {
      const row = document.querySelector('[data-testid="addon-version-row"]')
      let el: HTMLElement | null = row as HTMLElement | null
      while (el?.parentElement) {
        const style = window.getComputedStyle(el.parentElement)
        const oy = style.overflowY
        if (
          style.overflow === "auto" ||
          style.overflow === "scroll" ||
          oy === "auto" ||
          oy === "scroll"
        ) {
          return el.parentElement.scrollHeight
        }
        el = el.parentElement
      }
      return null
    })

    if (scrollHeight !== null && scrollHeight > previousScrollHeight) {
      return true
    }
  }

  return false
}

/**
 * Scrolls the virtualized Versions tab, fetching further pages, until the row
 * for `fileId` mounts, for at most `maxSteps`.
 */
export async function scrollVersionRowIntoView(
  page: Page,
  fileId: string,
  opts: { maxSteps?: number } = {}
): Promise<void> {
  const maxSteps = opts.maxSteps ?? 40
  const target = page.locator(byAddonVersionRow(fileId))
  let lastScrollTop = 0

  // Used by the fast path and the bottom-reached branch alike.
  const confirmFound = async (): Promise<void> => {
    await target.scrollIntoViewIfNeeded()
    await expect(target).toBeVisible({ timeout: VERSION_ROW_TIMEOUT })
  }

  // Not every caller has waited for a row to paint.
  await expect(page.locator(byTestId(TEST_IDS.addonVersionRow)).first(), {
    message:
      `scrollVersionRowIntoView: no version row of any kind ever mounted ` +
      `while looking for "${fileId}" — the Versions list may not have ` +
      "rendered yet"
  }).toBeVisible({ timeout: VERSIONS_RESPONSE_TIMEOUT })

  // Look for the row and, only if it is missing, scroll one viewport, in one
  // evaluate: as two calls, a page landing between them made the scroll skip
  // that page's first rows.
  const checkOrScroll = () =>
    page.evaluate((targetSelector) => {
      if (document.querySelector(targetSelector)) {
        return { found: true as const }
      }
      const row = document.querySelector('[data-testid="addon-version-row"]')
      let el: HTMLElement | null = row as HTMLElement | null
      while (el?.parentElement) {
        const style = window.getComputedStyle(el.parentElement)
        const oy = style.overflowY
        if (
          style.overflow === "auto" ||
          style.overflow === "scroll" ||
          oy === "auto" ||
          oy === "scroll"
        ) {
          const box = el.parentElement
          const before = box.scrollTop
          box.scrollTop = before + box.clientHeight
          return {
            found: false as const,
            before,
            after: box.scrollTop,
            height: box.clientHeight,
            scrollHeight: box.scrollHeight
          }
        }
        el = el.parentElement
      }
      return null
    }, byAddonVersionRow(fileId))

  for (let step = 0; step < maxSteps; step++) {
    let advanced = await checkOrScroll()

    // A miss can be a momentary remount (see CONTAINER_LOOKUP_RETRY_WINDOW),
    // so retry against a fresh row, bounded.
    if (!advanced) {
      const retryDeadline = Date.now() + CONTAINER_LOOKUP_RETRY_WINDOW
      while (!advanced && Date.now() < retryDeadline) {
        await page
          .locator(byTestId(TEST_IDS.addonVersionRow))
          .first()
          .waitFor({ state: "attached", timeout: 200 })
          .catch(() => {})
        advanced = await checkOrScroll()
      }
    }

    if (!advanced) {
      throw new Error(
        `scrollVersionRowIntoView: could not find the Versions list's ` +
          `scroll container while looking for version row "${fileId}" — ` +
          "its rows may have been replaced by a re-render since the wait " +
          "above, which only proves some row existed once, and stayed " +
          `unreachable for the full ${CONTAINER_LOOKUP_RETRY_WINDOW}ms retry window`
      )
    }
    if (advanced.found) {
      await confirmFound()
      return
    }
    lastScrollTop = advanced.after

    // A scroll that did not move means the bottom. Give the next page one
    // chance before calling the id absent. Call `confirmFound` here rather
    // than `continue`: on the last step `continue` would exit the loop into
    // the throw below.
    if (advanced.after === advanced.before) {
      await page.waitForTimeout(VERSION_PAGE_SETTLE)
      if ((await target.count()) > 0) {
        await confirmFound()
        return
      }

      // The bottom may be the real end or a page still loading. Growth of
      // `scrollHeight` shows a page landed, whether or not its rows are
      // mounted.
      const grew = await waitForListGrowth(page, advanced.scrollHeight)
      if ((await target.count()) > 0) {
        await confirmFound()
        return
      }
      if (grew) continue

      const mounted = await page
        .locator(byTestId(TEST_IDS.addonVersionRow))
        .count()
      throw new Error(
        `scrollVersionRowIntoView: version row "${fileId}" was not found ` +
          `after scrolling to the bottom of the Versions list (${mounted} ` +
          `rows mounted, scrollTop ${advanced.after}) — the version may ` +
          "not exist for this project"
      )
    }

    await page.waitForTimeout(VERSION_PAGE_SETTLE)
  }

  const mounted = await page.locator(byTestId(TEST_IDS.addonVersionRow)).count()
  throw new Error(
    `scrollVersionRowIntoView: version row "${fileId}" did not mount ` +
      `within ${maxSteps} scroll steps (${mounted} rows mounted, scrollTop ` +
      `${lastScrollTop})`
  )
}

/** How long installing one version from the Versions tab gets, as
 *  `INSTALL_TIMEOUT`. */
const VERSION_INSTALL_TIMEOUT = 120_000

/**
 * Installs `version.fileId` from the addon page's Versions tab. A version row
 * always passes `fileId`, so this goes through `instance.installMod`, not
 * `installLatestMod`. Scrolls the row into view first, since the list is
 * virtualized.
 */
export async function installAddonVersion(
  page: Page,
  version: AddonVersionSummary
): Promise<void> {
  const row = page.locator(byAddonVersionRow(version.fileId))
  // A version row holds three buttons: two Kobalte tooltip triggers with the
  // same accessible name and the real `Button`. Only the real one carries a
  // `variant` attribute; match its presence, since the value changes to
  // "green" once installed.
  const button = row.locator("button[variant]")
  // Armed before the scroll, so the click still follows it straight away.
  const waitForDownloaded = await armDownloadedWait(
    page,
    button,
    `installAddonVersion: file "${version.fileId}" never reported ` +
      'success (expected its text to read "Downloaded")',
    VERSION_INSTALL_TIMEOUT,
    version.fileId
  )
  await scrollVersionRowIntoView(page, version.fileId)
  await button.click()

  await waitForDownloaded()
}

/** How long `waitForModFilenameChange` polls: the update downloads a real file
 *  and waits for metadata caching before its task resolves. */
const UPDATE_TIMEOUT = 120_000

/** How long `waitForModFilenameChange` sleeps between polls. */
const UPDATE_POLL_INTERVAL = 2_000

/**
 * Polls fresh `openInstanceAddons` reads until `matches` finds an entry whose
 * `filename` is no longer `oldFilename`, or throws after `UPDATE_TIMEOUT`.
 * `instance.updateMod` only returns the task id, and the UI's own 10 s poll
 * is too short for a real download.
 */
export async function waitForModFilenameChange(
  page: Page,
  instanceName: string,
  opts: { oldFilename: string; matches: (mod: InstalledMod) => boolean }
): Promise<InstalledMod> {
  const start = Date.now()
  while (Date.now() - start < UPDATE_TIMEOUT) {
    const mods = await openInstanceAddons(page, instanceName)
    const found = mods.find(opts.matches)
    if (found && found.filename !== opts.oldFilename) {
      return found
    }
    await page.waitForTimeout(UPDATE_POLL_INTERVAL)
  }

  throw new Error(
    `waitForModFilenameChange: filename for "${instanceName}" never moved ` +
      `off "${opts.oldFilename}" within ${UPDATE_TIMEOUT}ms`
  )
}

/** How long the update click's `instance.updateMod` request may take to
 *  appear. It is sent at once, so this only absorbs a busy runner. */
const UPDATE_REQUEST_TIMEOUT = 10_000

/** How long `updateModViaRow` listens for the request and its answer. It
 *  outlasts the click, the request wait and all of `UPDATE_TIMEOUT`, so a
 *  slow answer is still recorded; it only bounds how long the listeners stay
 *  on the worker's page. */
const UPDATE_WATCH_TIMEOUT = 3 * UPDATE_TIMEOUT

/** The task id in an `instance.updateMod` answer body, or undefined when
 *  there is none (an rspc error, or a body that is not rspc JSON). */
export function updateTaskId(body: string): number | undefined {
  try {
    const result = (JSON.parse(body) as RspcEnvelope).result
    return result?.type === "response" && Number.isInteger(result.data)
      ? (result.data as number)
      : undefined
  } catch {
    return undefined
  }
}

/**
 * Clicks the update icon on `opts.oldFilename`'s row of the Addons tab (must
 * already be there) and waits for the update through
 * `waitForModFilenameChange`. Watches and logs the `instance.updateMod`
 * request and its answer, so a failure says whether the request was sent,
 * answered or stalled. No request within `UPDATE_REQUEST_TIMEOUT` fails.
 */
export async function updateModViaRow(
  page: Page,
  instanceName: string,
  opts: { oldFilename: string; matches: (mod: InstalledMod) => boolean }
): Promise<InstalledMod> {
  // Retires both listeners below once this returns, so a later test's
  // update in this worker cannot satisfy them.
  let watching = true
  const isUpdateMod = (request: Request) =>
    watching &&
    request.method() === "POST" &&
    rpcRoute(request.url()) === "instance.updateMod"

  // Both armed before the click, so a request sent while the click is still
  // being dispatched is not missed. Each ends in a catch: the click or the
  // test can end first, and a rejection nothing awaits would be reported
  // against a later test in this worker.
  const sent = page
    .waitForRequest(isUpdateMod, { timeout: UPDATE_WATCH_TIMEOUT })
    .then((request) => {
      const at = new Date()
      console.log(
        `[updateMod] sent at ${at.toISOString()}: ${request.postData()}`
      )
      return { request, at }
    })
    .catch(() => null)
  let answer:
    | { at: Date; status: number; body: string; taskId?: number }
    | undefined
  void page
    .waitForResponse((response) => isUpdateMod(response.request()), {
      timeout: UPDATE_WATCH_TIMEOUT
    })
    .then(async (response) => {
      const at = new Date()
      let body: string
      try {
        body = await response.text()
      } catch (error) {
        // An aborted request has a response but no body.
        body = `<no body: ${String(error)}>`
      }
      answer = {
        at,
        status: response.status(),
        body,
        taskId: updateTaskId(body)
      }
      console.log(
        `[updateMod] answered at ${at.toISOString()}: HTTP ${answer.status} ${body}`
      )
    })
    .catch(() => {})

  const describeUpdate = async (
    request: Request,
    sentAt: Date
  ): Promise<string> => {
    const asked = `The instance.updateMod request sent at ${sentAt.toISOString()}`
    if (!answer) {
      const failure = request.failure()
      return failure
        ? `${asked} failed without an answer: ${failure.errorText}.`
        : `${asked} has not been answered.`
    }
    const answered = `${asked} was answered at ${answer.at.toISOString()} with HTTP ${answer.status}`
    if (answer.taskId === undefined) {
      return `${answered} and no task id: ${answer.body}`
    }
    let state: string
    try {
      // The same core and token the renderer's own request used.
      const core = {
        origin: new URL(request.url()).origin,
        token: (await request.allHeaders())["x-api-token"] ?? ""
      }
      state = JSON.stringify(
        await readCore(page, core, "vtask.getTaskOutcome", answer.taskId)
      )
    } catch (error) {
      state = `unreadable (${String(error)})`
    }
    return `${answered} and task ${answer.taskId}, whose vtask.getTaskOutcome now reads ${state}.`
  }

  try {
    await page
      .locator(byModRow(opts.oldFilename))
      .locator(byTestId(TEST_IDS.modRowUpdate))
      .click()

    let timer: ReturnType<typeof setTimeout> | undefined
    const seen = await Promise.race([
      sent,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), UPDATE_REQUEST_TIMEOUT)
      })
    ])
    clearTimeout(timer)
    if (!seen) {
      throw new Error(
        `updateModViaRow: the update click sent no instance.updateMod ` +
          `request within ${UPDATE_REQUEST_TIMEOUT}ms (row ` +
          `"${opts.oldFilename}" in "${instanceName}")`
      )
    }

    try {
      return await waitForModFilenameChange(page, instanceName, opts)
    } catch (error) {
      throw appendToError(error, await describeUpdate(seen.request, seen.at))
    }
  } finally {
    watching = false
  }
}

/** How long `waitForModUpdateAvailable` polls. An install already waits for
 *  the metadata caching that sets `has_update`, so it is usually set at once;
 *  this leaves room. */
const HAS_UPDATE_TIMEOUT = 60_000

/** How long `waitForModUpdateAvailable` sleeps between polls. */
const HAS_UPDATE_POLL_INTERVAL = 2_000

/**
 * Polls the app's mod list until `matches` finds an entry with
 * `hasUpdate: true`, or throws after `HAS_UPDATE_TIMEOUT`.
 */
export async function waitForModUpdateAvailable(
  page: Page,
  instanceName: string,
  matches: (mod: InstalledMod) => boolean
): Promise<InstalledMod> {
  const start = Date.now()
  while (Date.now() - start < HAS_UPDATE_TIMEOUT) {
    const mods = await openInstanceAddons(page, instanceName)
    const found = mods.find(matches)
    if (found?.hasUpdate) {
      return found
    }
    await page.waitForTimeout(HAS_UPDATE_POLL_INTERVAL)
  }

  throw new Error(
    `waitForModUpdateAvailable: no matching mod in "${instanceName}" ever ` +
      `reported has_update within ${HAS_UPDATE_TIMEOUT}ms`
  )
}
