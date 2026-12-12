/**
 * Captures version lists for the mod-resolution tests. The scoped list (what
 * the app shows for the instance) is for ordering checks. The compatibility
 * check needs versions the app filtered out: on Modrinth the full list comes
 * straight from Modrinth's API; on CurseForge it is the app's own list for the
 * Minecraft version with the loader filter turned off.
 */

import { expect, type Page, type Response } from "@playwright/test"
import { settleOnScopedResponses } from "./mods.js"
import {
  curseforgeChannel,
  modrinthChannel,
  type ResolutionCandidate
} from "./resolution.js"
import { byTestId, TEST_IDS } from "./selectors.js"

export interface VersionLists {
  /** The app's list for the instance's Minecraft version and loader. For
   *  ordering checks only: everything in it is compatible. */
  scoped: ResolutionCandidate[]
  /** Versions without the loader filter (and on Modrinth without the Minecraft
   *  version filter either), for compatibility checks. */
  unfiltered: ResolutionCandidate[]
}

/**
 * Present only on the scoped request's URL: the scoped query sends
 * `game_versions`, which the unscoped one leaves out.
 */
const SCOPED_MARKER = "game_version"
const CAPTURE_TIMEOUT = 30_000

/** The `input` of `modplatforms.modrinth.getProjectVersions` as
 *  `InfiniteScrollVersionsQueryWrapper` sends it. `game_versions` and `loaders`
 *  are left out when unset. */
export interface ModrinthGetProjectVersionsInput {
  project_id: string
  game_versions?: string[]
  loaders?: string[]
}

/**
 * Decodes the `?input=` of a `modplatforms.modrinth.getProjectVersions` URL,
 * like `parseCurseforgeVersionsInput`. Returns `undefined` for any other URL.
 */
export function parseModrinthVersionsInput(
  url: string
): ModrinthGetProjectVersionsInput | undefined {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return undefined
  }
  if (parsed.pathname !== "/rspc/modplatforms.modrinth.getProjectVersions")
    return undefined
  const raw = parsed.searchParams.get("input")
  if (raw == null) return undefined
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (
    typeof value !== "object" ||
    value === null ||
    !("project_id" in value) ||
    typeof value.project_id !== "string" ||
    value.project_id.length === 0 ||
    ["game_versions", "loaders"].some(
      (key) =>
        key in value &&
        (!Array.isArray((value as Record<string, unknown>)[key]) ||
          !(value as Record<string, unknown[]>)[key].every(
            (entry) => typeof entry === "string"
          ))
    )
  ) {
    return undefined
  }
  return value as ModrinthGetProjectVersionsInput
}

/** Modrinth's public API, which needs no key. */
const MODRINTH_API_BASE = "https://api.modrinth.com/v2"

/** Modrinth's API guidelines ask clients to send a descriptive User-Agent. */
const MODRINTH_USER_AGENT =
  "gorilla-devs/GDLauncher-Carbon-e2e-tests (+https://github.com/gorilla-devs/GDLauncher-Carbon)"

/** Node's `fetch` has no timeout of its own. */
const DIRECT_FETCH_TIMEOUT_MS = 30_000

/**
 * `run` opens the add-on page and its Versions tab while this waits for the
 * app's scoped `getProjectVersions` responses to settle (see
 * `settleOnScopedResponses`). The scoped list must match the expected
 * Minecraft version and loader; the full list is fetched from Modrinth.
 */
export async function captureModrinthVersions(
  page: Page,
  projectId: string,
  run: () => Promise<void>,
  expected: { gameVersion: string; loader: string },
  deps: { fetchImpl?: typeof fetch } = {}
): Promise<VersionLists> {
  const queryName = "modplatforms.modrinth.getProjectVersions"

  const scoped = await settleOnScopedResponses(
    page,
    (r) => matchesModrinthScope(r.url(), { projectId, ...expected }),
    { timeout: CAPTURE_TIMEOUT, run }
  )

  if (scoped.length === 0) {
    throw new Error(
      `captureModrinthVersions: no ${queryName} request carrying a ` +
        `"${SCOPED_MARKER}" param was observed within ${CAPTURE_TIMEOUT}ms`
    )
  }

  // Last, not first: the scoping effect's repeat firing carries the same
  // params and the same result, and the last is closest to the rendered DOM.
  const scopedCandidates = await toCandidatesFromAppResponse(
    scoped[scoped.length - 1]
  )
  const unfilteredCandidates = await fetchUnfilteredDirect(
    projectId,
    deps.fetchImpl ?? fetch
  )

  return { scoped: scopedCandidates, unfiltered: unfilteredCandidates }
}

/** The fields read from a version, the same in the app's response and in
 *  Modrinth's API. */
interface RawModrinthVersion {
  id: string
  date_published: string
  version_type: string
  game_versions: string[]
  loaders: string[]
}

function toCandidates(raw: RawModrinthVersion[]): ResolutionCandidate[] {
  return raw.map((v) => ({
    id: v.id,
    datePublished: v.date_published,
    channel: modrinthChannel(v.version_type),
    gameVersions: v.game_versions,
    loaders: v.loaders.map((l) => l.toLowerCase())
  }))
}

async function toCandidatesFromAppResponse(
  response: Response
): Promise<ResolutionCandidate[]> {
  const body = (await response.json()) as {
    result?: { type?: string; data?: unknown }
  }
  if (body.result?.type === "error") {
    throw new Error(
      "captureModrinthVersions: rspc error: " + JSON.stringify(body.result.data)
    )
  }
  return toCandidates(body.result?.data as RawModrinthVersion[])
}

/**
 * Fetches every version of `projectId` from Modrinth's API.
 */
async function fetchUnfilteredDirect(
  projectId: string,
  fetchImpl: typeof fetch
): Promise<ResolutionCandidate[]> {
  const url = `${MODRINTH_API_BASE}/project/${projectId}/version`
  // A network failure or timeout rejects with a bare `TypeError: fetch
  // failed`, so it is wrapped in an error that names the request.
  const response = await fetchImpl(url, {
    headers: { "user-agent": MODRINTH_USER_AGENT },
    signal: AbortSignal.timeout(DIRECT_FETCH_TIMEOUT_MS)
  }).catch((cause) => {
    throw new Error(
      `captureModrinthVersions: direct Modrinth fetch for project ` +
        `"${projectId}" (${url}) failed before a response was even ` +
        "received — almost certainly a network-level failure (DNS, " +
        `connection reset, or exceeding this fetch's own ` +
        `${DIRECT_FETCH_TIMEOUT_MS}ms timeout), not an HTTP error status`,
      { cause }
    )
  })
  if (!response.ok) {
    throw new Error(
      `captureModrinthVersions: direct Modrinth fetch for project ` +
        `"${projectId}" failed: HTTP ${response.status} ${response.statusText}`
    )
  }
  const raw = (await response.json()) as RawModrinthVersion[]
  if (raw.length === 0) {
    throw new Error(
      `captureModrinthVersions: direct Modrinth fetch for project ` +
        `"${projectId}" returned zero versions — the unfiltered list is ` +
        "what makes compatibility assertions capable of failing, so " +
        "proceeding without it would silently weaken every caller"
    )
  }
  return toCandidates(raw)
}

/** CurseForge requests are told apart by their decoded `?input=`, not by
 *  substring: `"forge"` is a substring of `"neoforge"`. The scoped request has
 *  a `modLoaderType`; the loader-unfiltered one has it `null`. */
const CF_QUERY_NAME = "modplatforms.curseforge.getModFiles"
const CF_CAPTURE_TIMEOUT = 30_000
const CF_SETTLE_WINDOW = 1_000

/** The `input` of `modplatforms.curseforge.getModFiles`. `gameVersion` and
 *  `modLoaderType` are always present but may be `null`. */
interface CurseforgeGetModFilesInput {
  modId: number
  query: {
    index?: number | null
    pageSize?: number | null
    gameVersion?: string | null
    modLoaderType?: string | null
  }
}

/**
 * Decodes the `?input=` of a `modplatforms.curseforge.getModFiles` URL.
 * Returns `undefined` for any other or malformed URL.
 */
export function parseCurseforgeVersionsInput(
  url: string
): CurseforgeGetModFilesInput | undefined {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return undefined
  }
  if (parsed.pathname !== "/rspc/modplatforms.curseforge.getModFiles")
    return undefined
  const raw = parsed.searchParams.get("input")
  if (raw == null) return undefined
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (
    typeof value !== "object" ||
    value === null ||
    !("query" in value) ||
    typeof (value as { query?: unknown }).query !== "object" ||
    (value as { query?: unknown }).query === null
  ) {
    return undefined
  }
  const input = value as CurseforgeGetModFilesInput
  if (
    !Number.isInteger(input.modId) ||
    ![input.query.gameVersion, input.query.modLoaderType].every(
      (field) => field === null || typeof field === "string"
    )
  )
    return undefined
  return input
}

/** The `result.data` of a `getModFiles` response. */
interface RawCurseforgeGetModFilesResponse {
  data: RawCurseforgeFile[]
  pagination: {
    index: number
    pageSize: number
    resultCount: number
    totalCount: number
  }
}

interface RawCurseforgeFile {
  id: number
  /** ISO 8601 with a varying number of fractional digits; only passed to
   *  `Date.parse`. */
  fileDate: string
  /** A string such as `"stable"` (see `curseforgeChannel`). */
  releaseType: string
  /** Minecraft versions, loader names and tags in one array, e.g.
   *  `["NeoForge","1.20.1","Forge","1.20"]`. Split by
   *  `splitCurseforgeGameVersions`. */
  gameVersions: string[]
}

/** The loaders `SUPPORTED_MODLOADERS` offers, lowercased. Anything else in a
 *  file's `gameVersions` counts as a Minecraft version or tag. */
const KNOWN_CURSEFORGE_LOADERS = new Set([
  "forge",
  "fabric",
  "neoforge",
  "quilt"
])

function splitCurseforgeGameVersions(raw: string[]): {
  gameVersions: string[]
  loaders: string[]
} {
  const gameVersions: string[] = []
  const loaders: string[] = []
  for (const entry of raw) {
    const lower = entry.toLowerCase()
    if (KNOWN_CURSEFORGE_LOADERS.has(lower)) {
      loaders.push(lower)
    } else {
      gameVersions.push(entry)
    }
  }
  return { gameVersions, loaders }
}

function toCurseforgeCandidates(
  raw: RawCurseforgeFile[]
): ResolutionCandidate[] {
  return raw.map((f) => {
    const { gameVersions, loaders } = splitCurseforgeGameVersions(
      f.gameVersions
    )
    return {
      id: String(f.id),
      datePublished: f.fileDate,
      channel: curseforgeChannel(f.releaseType),
      gameVersions,
      loaders
    }
  })
}

/**
 * Parses one `getModFiles` response into `ResolutionCandidate`s. Throws when
 * `totalCount` is larger than the files returned, rather than checking against
 * a truncated list. `install_latest_curseforge_mod` asks for 200 files, so a
 * project above that is a limit of the app too.
 */
async function toCandidatesFromCurseforgeResponse(
  response: Response,
  label: string
): Promise<ResolutionCandidate[]> {
  const body = (await response.json()) as {
    result?: { type?: string; data?: unknown }
  }
  if (body.result?.type === "error") {
    throw new Error(
      `captureCurseforgeVersions (${label}): rspc error: ` +
        JSON.stringify(body.result.data)
    )
  }
  const payload = body.result?.data as
    | RawCurseforgeGetModFilesResponse
    | undefined
  if (!payload || !Array.isArray(payload.data) || !payload.pagination) {
    throw new Error(
      `captureCurseforgeVersions (${label}): unexpected getModFiles ` +
        `response shape (got ${JSON.stringify(body)})`
    )
  }

  const { totalCount } = payload.pagination
  if (payload.data.length < totalCount) {
    throw new Error(
      `captureCurseforgeVersions (${label}): pagination reports ` +
        `totalCount=${totalCount} but this response only carried ` +
        `${payload.data.length} file entries — the ${label} list would be ` +
        "truncated, and asserting against a truncated list is worse than " +
        "not asserting at all. install_latest_curseforge_mod itself " +
        "requests page_size: 200, so a project exceeding that is a real " +
        "limit of the app, not just of this test."
    )
  }

  return toCurseforgeCandidates(payload.data)
}

/**
 * Ticks "Override Filters" on the Versions tab and picks "All modloaders",
 * which requests the list without a loader filter. The selectors have no
 * accessible name; the modloader one is second.
 */
async function driveLoaderUnfilteredRequest(page: Page): Promise<void> {
  const overrideCheckbox = page.getByRole("checkbox", {
    name: "Override Filters",
    exact: true
  })
  const overrideLabel = page
    .locator('[data-gdl~="checkbox"]')
    .filter({ has: overrideCheckbox })
  await expect(overrideLabel, {
    message:
      "driveLoaderUnfilteredRequest: the addon page's Versions tab " +
      '"Override Filters" checkbox never appeared'
  }).toBeVisible()
  await expect(overrideCheckbox, {
    message:
      'driveLoaderUnfilteredRequest: the "Override Filters" checkbox never ' +
      "became enabled — the Versions tab never resolved its instance target"
  }).toBeEnabled()
  await expect(overrideCheckbox, {
    message:
      'driveLoaderUnfilteredRequest: the "Override Filters" checkbox was ' +
      "already checked on an instance-scoped addon page — it should open on " +
      "the instance's own filters"
  }).not.toBeChecked()
  await overrideLabel.click()
  await expect(overrideCheckbox, {
    message:
      'driveLoaderUnfilteredRequest: clicking the "Override Filters" label ' +
      "did not check its checkbox"
  }).toBeChecked()

  const modloaderTrigger = page
    .locator("div.mb-4.flex.h-12.gap-4 button")
    .nth(1)
  await expect(modloaderTrigger, {
    message:
      "driveLoaderUnfilteredRequest: the modloader selector never became " +
      "enabled after clicking the Override Filters checkbox"
  }).toBeEnabled()
  await modloaderTrigger.click()

  // A SelectItem is an <li> with the "option" role; matched by its text.
  const allModloadersOption = page
    .locator('[role="option"], li')
    .filter({ hasText: "All modloaders" })
    .first()
  await expect(allModloadersOption, {
    message:
      'driveLoaderUnfilteredRequest: no "All modloaders" option appeared ' +
      "after opening the modloader selector"
  }).toBeVisible()
  await allModloadersOption.click()
}

/**
 * `run` opens the add-on page and its Versions tab (with `?instanceId=`, so the
 * first request is scoped to the instance). This function then requests the
 * loader-unfiltered list itself (`driveLoaderUnfilteredRequest`).
 */
export async function captureCurseforgeVersions(
  page: Page,
  run: () => Promise<void>,
  expected: { projectId: number; gameVersion: string; loader: string },
  deps: {
    ready?: (page: Page) => Promise<void>
    driveUnfiltered?: (page: Page) => Promise<void>
  } = {}
): Promise<VersionLists> {
  const scoped: Response[] = []
  const unfiltered: Response[] = []

  const onResponse = (r: Response) => {
    const input = parseCurseforgeVersionsInput(r.url())
    if (
      input?.modId !== expected.projectId ||
      input.query.gameVersion !== expected.gameVersion
    )
      return
    const { gameVersion, modLoaderType } = input.query
    // A request with no gameVersion lists every Minecraft version, truncated
    // to 20; neither list wants it.
    if (gameVersion == null) return
    if (
      typeof modLoaderType === "string" &&
      modLoaderType.toLowerCase() === expected.loader.toLowerCase()
    ) {
      scoped.push(r)
    } else if (modLoaderType === null) {
      unfiltered.push(r)
    }
  }
  page.on("response", onResponse)

  try {
    await run()

    if (deps.ready) await deps.ready(page)
    else
      await expect(page.locator(byTestId(TEST_IDS.addonVersionRow)).first(), {
        message: "captureCurseforgeVersions: no version row mounted after run()"
      }).toBeVisible({ timeout: CF_CAPTURE_TIMEOUT })
    await (deps.driveUnfiltered ?? driveLoaderUnfilteredRequest)(page)

    // Wait until both lists have responses and nothing new arrived for a
    // moment: the scoped request can fire twice, and the unfiltered one only
    // starts after `run()`.
    const deadline = Date.now() + CF_CAPTURE_TIMEOUT
    let lastTotal = 0
    let stableSince: number | null = null
    while (Date.now() < deadline) {
      const total = scoped.length + unfiltered.length
      if (total !== lastTotal) {
        lastTotal = total
        stableSince = Date.now()
      } else if (
        scoped.length > 0 &&
        unfiltered.length > 0 &&
        stableSince !== null &&
        Date.now() - stableSince >= CF_SETTLE_WINDOW
      ) {
        break
      }
      await page.waitForTimeout(250)
    }
  } finally {
    page.off("response", onResponse)
  }

  if (scoped.length === 0) {
    throw new Error(
      `captureCurseforgeVersions: no ${CF_QUERY_NAME} request scoped to ` +
        "both a gameVersion and a modLoaderType was observed within " +
        `${CF_CAPTURE_TIMEOUT}ms`
    )
  }
  if (unfiltered.length === 0) {
    throw new Error(
      `captureCurseforgeVersions: no ${CF_QUERY_NAME} request scoped to a ` +
        "gameVersion but unfiltered by modLoaderType was observed within " +
        `${CF_CAPTURE_TIMEOUT}ms — driveLoaderUnfilteredRequest may not ` +
        "have actually changed the modloader selector"
    )
  }

  // The last response of each is closest to what is rendered.
  const scopedCandidates = await toCandidatesFromCurseforgeResponse(
    scoped[scoped.length - 1],
    "scoped"
  )
  const unfilteredCandidates = await toCandidatesFromCurseforgeResponse(
    unfiltered[unfiltered.length - 1],
    "unfiltered"
  )

  return { scoped: scopedCandidates, unfiltered: unfilteredCandidates }
}

export function matchesModrinthScope(
  url: string,
  expected: { projectId: string; gameVersion: string; loader: string }
): boolean {
  const input = parseModrinthVersionsInput(url)
  return (
    input?.project_id === expected.projectId &&
    input.game_versions?.length === 1 &&
    input.game_versions[0] === expected.gameVersion &&
    input.loaders?.length === 1 &&
    input.loaders[0].toLowerCase() === expected.loader.toLowerCase()
  )
}
