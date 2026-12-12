/**
 * Modpack spec helpers: reads a pack version's own `.mrpack` index (so
 * expectations are derived, not hardcoded) and drives the UI for install,
 * version change, unlock, unpair and repair.
 */

import { createHash } from "node:crypto"
import { inflateRawSync } from "node:zlib"
import { expect, type Page } from "@playwright/test"
import {
  byAddonVersionRow,
  byInstanceName,
  byModpackVersionOption,
  byTestId,
  TEST_IDS
} from "./selectors.js"
import {
  describeSearchRowClick,
  dismissSearchOnboardingTip,
  scrollVersionRowIntoView,
  searchRowIcon
} from "./mods.js"
import {
  armInstallOperation,
  runInstallAndWait,
  waitForInstallComplete
} from "./instances.js"

export interface PackFile {
  path: string
  /** Absent for CurseForge manifests, which name project/file ids rather
   *  than hashes. */
  sha512?: string
  size: number
}

export interface PackOverrideFile {
  /** Forward-slash path with the common/client override prefix stripped, as
   *  in `PackIndex.overrides`. */
  path: string
  /** sha256 of the override's bytes in the archive (the index declares no
   *  hash for overrides). sha256 to match `instanceTree.ts`'s
   *  `TreeEntry.sha256`. */
  sha256: string
}

export interface PackIndex {
  /** Files the pack declares by hash (Modrinth: `files[]`). Paths are
   *  forward-slash with no leading slash. */
  files: PackFile[]
  /** Effective paths from the common and client overrides, prefix stripped.
   *  Hashes are in `overrideFiles`. */
  overrides: string[]
  /** `overrides` with each file's hash: same paths, same order. */
  overrideFiles: PackOverrideFile[]
  minecraft: string
  loader: { type: string; version: string }
}

interface ZipEntry {
  name: string
  body: Buffer
}

/** Reads a ZIP's entries through its central directory. Supports methods 0
 *  (stored) and 8 (deflate), the two `.mrpack` archives use, and throws by
 *  name on any other. */
function readZip(zip: Buffer): ZipEntry[] {
  // The EOCD comment is at most 65535 bytes, so the record starts no earlier
  // than that before the end; bounding the scan keeps a non-zip buffer from
  // being walked back to offset 0.
  const MAX_EOCD_COMMENT = 0xffff
  const scanFloor = Math.max(0, zip.length - 22 - MAX_EOCD_COMMENT)
  let end = -1
  for (let i = zip.length - 22; i >= scanFloor; i--) {
    if (zip.readUInt32LE(i) === 0x06054b50) {
      end = i
      break
    }
  }
  if (end === -1)
    throw new Error("not a zip archive: no end-of-central-directory")

  const count = zip.readUInt16LE(end + 10)
  let ptr = zip.readUInt32LE(end + 16)
  const entries: ZipEntry[] = []

  for (let i = 0; i < count; i++) {
    if (zip.readUInt32LE(ptr) !== 0x02014b50) {
      throw new Error(`corrupt zip: bad central directory header at ${ptr}`)
    }
    const method = zip.readUInt16LE(ptr + 10)
    const compressedSize = zip.readUInt32LE(ptr + 20)
    const nameLen = zip.readUInt16LE(ptr + 28)
    const extraLen = zip.readUInt16LE(ptr + 30)
    const commentLen = zip.readUInt16LE(ptr + 32)
    const localOffset = zip.readUInt32LE(ptr + 42)
    const name = zip.subarray(ptr + 46, ptr + 46 + nameLen).toString("utf8")

    // Check the local header signature before trusting its lengths: a bad
    // offset would shift the data window, and a stored entry has no inflate
    // step to fail.
    if (zip.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error(`corrupt zip: bad local file header at ${localOffset}`)
    }
    const localNameLen = zip.readUInt16LE(localOffset + 26)
    const localExtraLen = zip.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + localNameLen + localExtraLen
    const raw = zip.subarray(dataStart, dataStart + compressedSize)

    let body: Buffer
    if (method === 0) body = Buffer.from(raw)
    else if (method === 8) body = inflateRawSync(raw)
    else
      throw new Error(
        `unsupported zip compression method ${method} for ${name}`
      )

    entries.push({ name, body })
    ptr += 46 + nameLen + extraLen + commentLen
  }

  return entries
}

const KNOWN_LOADERS = [
  ["fabric-loader", "fabric"],
  ["quilt-loader", "quilt"],
  ["forge", "forge"],
  ["neoforge", "neoforge"]
] as const

export function parseMrpackIndex(zip: Buffer): PackIndex {
  const entries = readZip(zip)
  const indexEntry = entries.find((e) => e.name === "modrinth.index.json")
  if (!indexEntry) {
    throw new Error("archive holds no modrinth.index.json — not a .mrpack")
  }

  const index = JSON.parse(indexEntry.body.toString("utf8")) as {
    dependencies: Record<string, string>
    files: {
      path: string
      hashes: { sha512: string }
      fileSize: number
      env?: { client: string }
    }[]
  }

  const loaderKey = KNOWN_LOADERS.find(([key]) => index.dependencies[key])
  if (!loaderKey) {
    throw new Error(
      `pack declares no known loader; dependencies were ${JSON.stringify(index.dependencies)}`
    )
  }

  // Built once so `overrides` and `overrideFiles` agree. Same precedence as
  // the launcher's extraction: client wins whatever the archive order.
  // Server-only overrides do not apply to the client.
  const effective = new Map<string, PackOverrideFile>()
  for (const layer of ["overrides/", "client-overrides/"]) {
    for (const entry of entries) {
      if (!entry.name.startsWith(layer) || entry.name.endsWith("/")) continue
      const relative = entry.name.slice(layer.length)
      if (
        !relative ||
        relative
          .split("/")
          .some((part) => part === ".." || part === "." || part === "")
      )
        continue
      effective.set(relative, {
        path: relative,
        sha256: createHash("sha256").update(entry.body).digest("hex")
      })
    }
  }
  const overrideFiles = [...effective.values()]

  return {
    files: index.files
      .filter((f) => !f.env || f.env.client === "required")
      .map((f) => ({
        path: f.path,
        sha512: f.hashes.sha512,
        size: f.fileSize
      })),
    overrides: overrideFiles.map((f) => f.path),
    overrideFiles,
    minecraft: index.dependencies.minecraft,
    loader: {
      type: loaderKey[1],
      version: index.dependencies[loaderKey[0]]
    }
  }
}

/** Every path the pack owns: declared files plus overrides, deduplicated
 *  because an override may shadow a declared file. */
export function packPaths(index: PackIndex): string[] {
  return [
    ...new Set([...index.files.map((f) => f.path), ...index.overrides])
  ].sort()
}

const MODRINTH_API = "https://api.modrinth.com/v2"
const UA = "gdlauncher-e2e-tests/1.0"

export async function fetchMrpackIndex(versionId: string): Promise<PackIndex> {
  const versionRes = await fetch(`${MODRINTH_API}/version/${versionId}`, {
    headers: { "User-Agent": UA }
  })
  if (!versionRes.ok) {
    throw new Error(
      `Modrinth version ${versionId} fetch failed: ${versionRes.status} ${versionRes.statusText} ` +
        `— if this is a 404 the pack author deleted the version, and ` +
        `helpers/modpackFixtures.ts needs re-pinning`
    )
  }
  const version = (await versionRes.json()) as {
    files: { url: string; primary: boolean }[]
  }
  const file = version.files.find((f) => f.primary) ?? version.files[0]
  if (!file) throw new Error(`Modrinth version ${versionId} has no files`)

  const zipRes = await fetch(file.url, { headers: { "User-Agent": UA } })
  if (!zipRes.ok) {
    throw new Error(
      `Modrinth pack download failed: ${zipRes.status} ${zipRes.statusText}`
    )
  }
  return parseMrpackIndex(Buffer.from(await zipRes.arrayBuffer()))
}

/** How long a live modpack search gets to return the pack. A query's first
 *  hit on Modrinth's search can take about 30 s cold (later hits are
 *  instant), and each spec searches a different pack. Modrinth also caches
 *  its own 5xx, so a fast repeat can be a cached failure. */
const MODPACK_SEARCH_TIMEOUT = 90_000

/** How long the library gets to show the new tile. `ModpackDownloadButton`
 *  navigates on `prepareInstance` success, so this covers a render, not a
 *  download. */
const TILE_APPEAR_TIMEOUT = 30_000

/** How long a search row's click gets to reach its addon page's route. The
 *  router commits the URL only after the live project fetch settles. */
const ADDON_ROUTE_TIMEOUT = 30_000

/** The project id and platform of the addon page `url` is on, or undefined.
 *  Shared by `openModpackPage` and `armModpackCreation`. */
function selectedModpackRoute(
  url: URL
): { project: string; platform: string } | undefined {
  const route = /^#\/addon\/([^/]+)\/([^/?]+)(?:[/?]|$)/.exec(url.hash)
  return route
    ? { project: decodeURIComponent(route[1]), platform: route[2] }
    : undefined
}

/** Whether `id` is in `platform`'s id space: CurseForge ids are integers,
 *  Modrinth ids are base62 strings (never all digits in these fixtures). */
export function isPlatformProjectId(
  id: string,
  platform: "curseforge" | "modrinth"
): boolean {
  const numeric = /^\d+$/.test(id)
  return platform === "curseforge" ? numeric : id.length > 0 && !numeric
}

/**
 * Navigates from wherever `page` is to a modpack's addon page, by search.
 * Never by URL: a reload would drop the worker's login state.
 */
export async function openModpackPage(
  page: Page,
  query: string,
  platform: "curseforge" | "modrinth"
): Promise<void> {
  await page.click(byTestId(TEST_IDS.navbarLogo))
  await expect(page.locator(byTestId(TEST_IDS.libraryRoot))).toBeVisible()

  // `EnhancedSearchBar` is the only way to `/search` without an
  // `instanceId` (the other entry points open the mod flow). Clicking the
  // collapsed input navigates.
  await page.click(byTestId(TEST_IDS.searchInput))
  await page.fill(byTestId(TEST_IDS.searchInput), query)

  // The click can open the one-time search syntax tip, whose full-screen
  // backdrop blocks the platform filter. `dismissStartupModals` marks it seen
  // after login; this is a backstop.
  await dismissSearchOnboardingTip(page)

  // The platform radio toggles: clicking a checked one clears the filter, so
  // read `checked` first. An unfiltered search could install another pack.
  const platformTestId =
    platform === "curseforge"
      ? TEST_IDS.searchPlatformCurseforge
      : TEST_IDS.searchPlatformModrinth
  const platformWrapper = page.locator(byTestId(platformTestId))
  const platformRadio = platformWrapper.locator('input[type="radio"]')
  if (!(await platformRadio.isChecked())) {
    await platformWrapper.click()
  }
  await expect(platformRadio, {
    message:
      `openModpackPage: platform filter is not selecting "${platform}" ` +
      "after the set-not-toggle click — a regression here would otherwise " +
      "search unfiltered (or the wrong platform) with nothing failing loudly"
  }).toBeChecked()

  // The results follow `debouncedSearchQuery()` (500 ms, leading and
  // trailing), so right after the click the list can still show both
  // platforms. Rows carry no platform, but the id spaces do not overlap, so
  // wait for a first row whose id belongs to the requested platform.
  const firstResult = page.locator(byTestId(TEST_IDS.searchResultRow)).first()
  await expect(firstResult).toBeVisible({ timeout: MODPACK_SEARCH_TIMEOUT })
  let projectId = null as string | null
  await expect
    .poll(
      async () => {
        projectId = await firstResult.getAttribute("data-project-id")
        return projectId !== null && isPlatformProjectId(projectId, platform)
      },
      {
        timeout: MODPACK_SEARCH_TIMEOUT,
        message:
          `openModpackPage: the first search result never became a ` +
          `${platform} project after the platform filter was set`
      }
    )
    .toBe(true)
  if (!projectId) {
    throw new Error(
      "openModpackPage: the first search result row carries no data-project-id"
    )
  }
  // Click the icon, far from the row's Download button (see
  // `searchRowIcon`): a click on the row's centre once installed the pack
  // instead of opening it. What lay under the click goes into the error.
  const icon = searchRowIcon(firstResult)
  const clickTarget = await describeSearchRowClick(firstResult, icon)
  await icon.click()

  // `click()` resolving does not mean the app left `/search`: the router
  // writes the new hash only after the route's transition (lazy chunk plus
  // project query) settles. Wait for the addon page of the clicked row on the
  // requested platform, so a stale row fails here by name.
  await page
    .waitForURL(
      (url) => {
        const route = selectedModpackRoute(url)
        return route?.project === projectId && route.platform === platform
      },
      { timeout: ADDON_ROUTE_TIMEOUT }
    )
    .catch(() => {
      throw new Error(
        `openModpackPage: clicking the first ${platform} result ` +
          `(${projectId}) never reached /addon/${projectId}/${platform} ` +
          `within ${ADDON_ROUTE_TIMEOUT}ms (still at ${page.url()}; ` +
          "/library is where a row's Download button lands once it has " +
          `installed the pack). Just before the click: ${clickTarget}`
      )
    })
}

/** Reads the name of the tile the install just created. It differs between
 *  the Overview button and a Versions row, so it is read, not predicted. */
async function newestTileName(page: Page, before: string[]): Promise<string> {
  const tiles = page.locator(byTestId(TEST_IDS.instanceTile))
  await expect
    .poll(async () => (await tiles.count()) - before.length, {
      timeout: TILE_APPEAR_TIMEOUT
    })
    .toBeGreaterThan(0)

  const names = await tiles.evaluateAll((els) =>
    els.map((el) => el.getAttribute("data-instance-name") ?? "")
  )
  const added = names.filter((n) => !before.includes(n))
  if (added.length !== 1) {
    throw new Error(
      `expected exactly one new instance tile after the modpack install, ` +
        `saw ${added.length}: ${JSON.stringify(added)}`
    )
  }
  return added[0]
}

async function tileNames(page: Page): Promise<string[]> {
  return page
    .locator(byTestId(TEST_IDS.instanceTile))
    .evaluateAll((els) =>
      els.map((el) => el.getAttribute("data-instance-name") ?? "")
    )
}

function armModpackCreation(
  page: Page,
  platform: "curseforge" | "modrinth",
  fileId?: string
) {
  const route = selectedModpackRoute(new URL(page.url()))
  if (route?.platform !== platform)
    throw new Error(`No exact selected modpack route (at ${page.url()})`)
  const project = route.project
  return armInstallOperation(page, {
    create: (input) => {
      const pack = (
        input as {
          version?: {
            Modpack?: {
              type?: string
              value?: {
                project_id?: string | number
                version_id?: string
                file_id?: number
              }
            }
          }
        } | null
      )?.version?.Modpack
      return (
        pack?.type === platform &&
        String(pack.value?.project_id) === project &&
        (!fileId ||
          String(
            platform === "curseforge"
              ? pack.value?.file_id
              : pack.value?.version_id
          ) === fileId)
      )
    }
  })
}

/** Installs the pack's latest from the Overview page's Download button (no
 *  `fileId`, so the button picks the version). Returns the instance name. */
export async function installModpackLatest(
  page: Page,
  query: string,
  platform: "curseforge" | "modrinth"
): Promise<string> {
  await page.click(byTestId(TEST_IDS.navbarLogo))
  const before = await tileNames(page)

  await openModpackPage(page, query, platform)
  const operation = armModpackCreation(page, platform)
  try {
    await page.click(byTestId(TEST_IDS.modpackDownloadButton))
    const name = await newestTileName(page, before)
    await waitForInstallComplete(page, name, { operation })
    return name
  } finally {
    operation.dispose()
  }
}

/** How long the Versions route is watched before it is trusted. A bounce back
 *  to `/library` would land within about 150 ms, after reaching the route. */
const VERSIONS_TAB_SETTLE_WINDOW = 1_000

/** The addon page's Versions sub-route, on either platform. */
const ADDON_VERSIONS_ROUTE_PATTERN =
  /#\/addon\/[^/]+\/[^/]+\/versions(?:[/?]|$)/

/** Installs one pack version from the addon page's Versions tab
 *  (`ModpackDownloadButton` with a `fileId`). Returns the instance name,
 *  which here is the version name, not the project title.
 *
 * Asserts its way to the version row instead of retrying: a bounce back to
 * `/library` after reaching the Versions route fails the test. */
export async function installModpackVersion(
  page: Page,
  query: string,
  platform: "curseforge" | "modrinth",
  fileId: string
): Promise<string> {
  await page.click(byTestId(TEST_IDS.navbarLogo))
  // Wait for the grid before snapshotting: on a library still rendering,
  // `tileNames` is short and later tiles would count as created by this
  // install.
  await expect(page.locator(byTestId(TEST_IDS.libraryRoot))).toBeVisible()
  const before = await tileNames(page)

  await openModpackPage(page, query, platform)
  // The tab bar is a real `role="tab"` list.
  await page.getByRole("tab", { name: "Versions" }).click()

  await page.waitForTimeout(VERSIONS_TAB_SETTLE_WINDOW)
  expect(page.url(), {
    message:
      "installModpackVersion: the Versions tab click reached the route and " +
      `then left it — ${VERSIONS_TAB_SETTLE_WINDOW}ms later the app was at ` +
      `${page.url()}. That is the silent bounce back to /library, and it is ` +
      "supposed to be fixed; do not paper over it with a retry"
  }).toMatch(ADDON_VERSIONS_ROUTE_PATTERN)

  await scrollVersionRowIntoView(page, fileId)

  // `modpackVersionDownloadButton`, not `modpackDownloadButton`: the header
  // button shows on every tab. Scoped to the row, which may also hold a
  // `ServerPackDownloadButton`.
  const operation = armModpackCreation(page, platform, fileId)
  try {
    await page
      .locator(byAddonVersionRow(fileId))
      .locator(byTestId(TEST_IDS.modpackVersionDownloadButton))
      .click()
    const name = await newestTileName(page, before)
    await waitForInstallComplete(page, name, { operation })
    return name
  } finally {
    operation.dispose()
  }
}

/** How long the tile click gets to reach the instance route at all. A bounce
 *  is caught by the settle window, not by this. */
const OPEN_INSTANCE_NAV_TIMEOUT = 15_000

/** How long a landed navigation is watched before it is trusted: long enough
 *  for the instance page's effect to bounce once the instance list loads. */
const OPEN_INSTANCE_SETTLE_WINDOW = 500

/** An instance detail page's route on any tab (`/library/<id>`, optionally
 *  followed by a sub-route or query). Never matches the bare grid. */
const INSTANCE_ROUTE_PATTERN = /#\/library\/\d+(?:[/?]|$)/

/**
 * Opens `instanceName`'s detail page from the library grid and asserts it
 * stays open, without retrying. The two checks around the settle window
 * report separately: never reaching the route (wrong name, unclickable tile,
 * slow render) or reaching it and bouncing back to `/library`.
 */
export async function openInstance(
  page: Page,
  instanceName: string
): Promise<void> {
  await page.click(byTestId(TEST_IDS.navbarLogo))
  await expect(page.locator(byTestId(TEST_IDS.libraryRoot))).toBeVisible()
  await page.click(byInstanceName(instanceName))

  await page
    .waitForURL(INSTANCE_ROUTE_PATTERN, {
      timeout: OPEN_INSTANCE_NAV_TIMEOUT
    })
    .catch(() => {
      throw new Error(
        `openInstance: clicking "${instanceName}"'s tile never reached the ` +
          `instance route within ${OPEN_INSTANCE_NAV_TIMEOUT}ms (still at ` +
          `${page.url()}). That is not the /library bounce — look at the ` +
          "instance name, the tile, or render time"
      )
    })

  await page.waitForTimeout(OPEN_INSTANCE_SETTLE_WINDOW)
  expect(page.url(), {
    message:
      `openInstance: "${instanceName}"'s detail page opened and then ` +
      `bounced back to ${page.url()} within ` +
      `${OPEN_INSTANCE_SETTLE_WINDOW}ms — Library/Instance/index.tsx's ` +
      "createEffect is navigating away again; fix it there rather than " +
      "retrying the click here"
  }).toMatch(INSTANCE_ROUTE_PATTERN)
}

/** Opens `instanceName`'s Settings tab and stays there. `unlockModpack` and
 *  `unpairModpack` do not navigate either, so a caller must go back to
 *  `/library` itself before `ensureLibraryInteractive` or
 *  `deleteInstanceViaUi`. */
export async function openInstanceSettings(
  page: Page,
  instanceName: string
): Promise<void> {
  await openInstance(page, instanceName)
  await page.getByRole("tab", { name: "Settings" }).click()
}

/** How long a version option gets once the select is open, well under the
 *  60 s action timeout. */
const VERSION_OPTION_CLICK_TIMEOUT = 15_000

/**
 * Picks a version in the open version modal and confirms, without waiting
 * for the install (for specs that expect a refusal or kill the core).
 */
export async function pickModpackVersionAndConfirm(
  page: Page,
  versionId: string
): Promise<void> {
  await page.click(byTestId(TEST_IDS.modpackVersionSelect))
  await page
    .locator(byModpackVersionOption(versionId))
    .click({ timeout: VERSION_OPTION_CLICK_TIMEOUT })
  await page.click(byTestId(TEST_IDS.modpackVersionUpdateConfirm))
}

/**
 * Changes an instance's modpack version through the modal and waits for the
 * task to succeed (the modal closes before the task runs). For a refused
 * change use `pickModpackVersionAndConfirm`.
 */
export async function changeModpackVersion(
  page: Page,
  instanceName: string,
  versionId: string
): Promise<void> {
  await openInstanceSettings(page, instanceName)
  await page.click(byTestId(TEST_IDS.instanceSettingsChangeVersion))
  await runInstallAndWait(page, instanceName, "instance.changeModpack", () =>
    pickModpackVersionAndConfirm(page, versionId)
  )
}

/** Unlocks a modpack instance. The UI has no way to lock it again. Stays on
 *  the Settings tab (see `openInstanceSettings`). */
export async function unlockModpack(
  page: Page,
  instanceName: string
): Promise<void> {
  await openInstanceSettings(page, instanceName)
  await page.click(byTestId(TEST_IDS.instanceSettingsUnlock))
  await expect(
    page.locator(byTestId(TEST_IDS.instanceSettingsUnlock))
  ).toHaveCount(0)
}

/** Unpairs a modpack instance through the `unpair_confirmation` modal. Stays
 *  on the Settings tab, which then has no modpack block. */
export async function unpairModpack(
  page: Page,
  instanceName: string
): Promise<void> {
  await openInstanceSettings(page, instanceName)
  await page.click(byTestId(TEST_IDS.instanceSettingsUnpair))
  await page.click(byTestId(TEST_IDS.confirmUnpairConfirm))
  await expect(
    page.locator(byTestId(TEST_IDS.instanceSettingsUnpair))
  ).toHaveCount(0)
}

/** Repair is in the instance page's overflow menu. It is disabled without a
 *  modpack, so this throws by name on a plain instance. */
export async function repairModpack(
  page: Page,
  instanceName: string
): Promise<void> {
  await openInstance(page, instanceName)
  await page.click(byTestId(TEST_IDS.instanceMenuTrigger))
  const entry = page.locator(byTestId(TEST_IDS.instanceMenuRepair))
  await expect(
    entry,
    `the repair menu entry was disabled for "${instanceName}" — the ` +
      `instance has no modpack association`
  ).toBeEnabled()
  await entry.click()
  await runInstallAndWait(page, instanceName, "instance.repairModpack", () =>
    page.click(byTestId(TEST_IDS.repairModpackConfirm))
  )
}
