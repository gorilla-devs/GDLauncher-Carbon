import type { Page, Response } from "@playwright/test"
import { expect, test } from "./fixtures/index.js"
import { attachCoreLogOnFailure } from "./fixtures/electronApp.js"
import { byModRow, byTestId, TEST_IDS } from "./helpers/selectors.js"
import { ensureLibraryInteractive } from "./helpers/instances.js"
import {
  cleanupInstalledMod,
  deleteModViaUi,
  installAddonVersion,
  installModIntoInstance,
  openAddonPage,
  openAddonVersions,
  openInstanceAddons,
  pickOlderVersion,
  searchForMod,
  updateModViaRow,
  waitForModUpdateAvailable,
  type InstalledMod
} from "./helpers/mods.js"
import { listModFiles, verifyModInstalled } from "./helpers/modVerify.js"
import {
  newestInstallCandidate,
  newestUpdateCandidate
} from "./helpers/resolution.js"
import {
  captureCurseforgeVersions,
  captureModrinthVersions,
  parseCurseforgeVersionsInput,
  parseModrinthVersionsInput,
  type VersionLists
} from "./helpers/resolutionCapture.js"
import {
  RESOLUTION_PROJECT_CURSEFORGE_ID,
  RESOLUTION_PROJECT_MODRINTH_ID,
  RESOLUTION_PROJECT_QUERY
} from "./helpers/resolutionFixtures.js"
import { reportCleanupFailure, withCleanup } from "./helpers/cleanup.js"

/**
 * Installing an add-on without picking a version takes the newest build
 * compatible with the instance's Minecraft version and loader, on a Fabric
 * and a Forge instance. `VersionLists.scoped` is used only for ordering;
 * compatibility is checked against `unfiltered`.
 */

/** The Minecraft version of both `installedInstance` and `forgeInstance`. */
const MC_VERSION = "1.20.1"

type ResolutionLoader = "fabric" | "forge"

interface ResolutionInstance {
  page: Page
  instanceName: string
  modsDir: string
}

const matchesClothConfig = (mod: InstalledMod) =>
  mod.modrinthProjectId === RESOLUTION_PROJECT_MODRINTH_ID

/** Keys on `curseforgeProjectId`, which is set at CurseForge install time.
 *  `modrinthProjectId` is not reliable here: a background pass can fill it
 *  in by file hash for a jar installed from CurseForge. */
const CURSEFORGE_PROJECT_ID = Number(RESOLUTION_PROJECT_CURSEFORGE_ID)
const matchesClothConfigCurseforge = (mod: InstalledMod) =>
  mod.curseforgeProjectId === CURSEFORGE_PROJECT_ID

/** `modloaders` is filled in by the same background metadata pass as
 *  `has_update`, so it can read `[]` right after an install. */
const MODLOADERS_TIMEOUT = 60_000
const MODLOADERS_POLL_INTERVAL = 2_000

/**
 * Polls the app's mod list until `matches` finds an entry with a non-empty
 * `modloaders`, or throws after `MODLOADERS_TIMEOUT`.
 */
async function waitForModloadersPopulated(
  page: Page,
  instanceName: string,
  matches: (mod: InstalledMod) => boolean
): Promise<InstalledMod> {
  const start = Date.now()
  while (Date.now() - start < MODLOADERS_TIMEOUT) {
    const mods = await openInstanceAddons(page, instanceName)
    const found = mods.find(matches)
    if (found && found.modloaders.length > 0) {
      return found
    }
    await page.waitForTimeout(MODLOADERS_POLL_INTERVAL)
  }

  throw new Error(
    `waitForModloadersPopulated: modloaders for "${instanceName}" never ` +
      `populated within ${MODLOADERS_TIMEOUT}ms`
  )
}

/** The metadata pass that sets `has_update` also clears it once the newest
 *  build is installed. */
const NO_UPDATE_TIMEOUT = 60_000
const NO_UPDATE_POLL_INTERVAL = 2_000

/**
 * Polls the app's mod list until `matches` finds an entry with
 * `hasUpdate: false`, or throws after `NO_UPDATE_TIMEOUT`. Only meaningful
 * after `waitForModUpdateAvailable` saw `true` on the same mod.
 */
async function waitForModUpdateToClear(
  page: Page,
  instanceName: string,
  matches: (mod: InstalledMod) => boolean
): Promise<InstalledMod> {
  const start = Date.now()
  while (Date.now() - start < NO_UPDATE_TIMEOUT) {
    const mods = await openInstanceAddons(page, instanceName)
    const found = mods.find(matches)
    if (found && !found.hasUpdate) {
      return found
    }
    await page.waitForTimeout(NO_UPDATE_POLL_INTERVAL)
  }

  throw new Error(
    `waitForModUpdateToClear: hasUpdate for a matching mod in ` +
      `"${instanceName}" never returned to false within ` +
      `${NO_UPDATE_TIMEOUT}ms after updating to the newest compatible build`
  )
}

/**
 * Installs the latest Cloth Config API into one instance and checks it,
 * returning the resolved Modrinth version id. `loader` is the loader `inst`
 * runs, which its fixture doesn't expose.
 */
async function resolveForInstance(
  inst: ResolutionInstance,
  loader: ResolutionLoader
): Promise<{ modrinthVersionId: string }> {
  const { page, instanceName, modsDir } = inst

  await openInstanceAddons(page, instanceName)
  await searchForMod(page, {
    platform: "modrinth",
    query: RESOLUTION_PROJECT_QUERY
  })

  // Checks that the app's scoped request carried this instance's Minecraft
  // version and loader. The core's own call to Modrinth can't be seen from
  // here; the jar's `modloaders` check below covers that. Decoded rather than
  // substring-matched, since "forge" is part of "neoforge".
  let scopedRequestUrl: string | undefined
  const onResponse = (r: Response) => {
    const url = r.url()
    if (!url.includes("modplatforms.modrinth.getProjectVersions")) return
    const input = parseModrinthVersionsInput(url)
    if (
      input?.project_id === RESOLUTION_PROJECT_MODRINTH_ID &&
      input.game_versions?.length === 1 &&
      input.game_versions[0] === MC_VERSION &&
      input.loaders?.length === 1 &&
      input.loaders[0].toLowerCase() === loader
    ) {
      scopedRequestUrl = url
    }
  }
  page.on("response", onResponse)

  let versions: VersionLists
  try {
    versions = await captureModrinthVersions(
      page,
      RESOLUTION_PROJECT_MODRINTH_ID,
      async () => {
        // Opened inside the capture window so the scoped request, sent once
        // the page has the instance details, is never missed.
        await openAddonPage(page, RESOLUTION_PROJECT_MODRINTH_ID)
        await page.getByRole("tab", { name: "Versions" }).click()
      },
      { gameVersion: MC_VERSION, loader }
    )
  } finally {
    page.off("response", onResponse)
  }

  if (!scopedRequestUrl) {
    throw new Error(
      `resolveForInstance (${loader}): no ` +
        "modplatforms.modrinth.getProjectVersions request was observed " +
        `carrying both "${MC_VERSION}" and "${loader}" in its URL — the ` +
        `scoped request never reached the renderer with "${instanceName}"'s ` +
        "own Minecraft version/loader."
    )
  }

  await installModIntoInstance(page, { instanceName })

  const mods = await openInstanceAddons(page, instanceName)
  const installed = mods.find(matchesClothConfig)
  if (!installed) {
    throw new Error(
      `resolveForInstance (${loader}): instance.getInstanceMods for ` +
        `"${instanceName}" has no entry matching project ` +
        `${RESOLUTION_PROJECT_MODRINTH_ID} after install (got ` +
        `${JSON.stringify(mods)})`
    )
  }

  const modrinthVersionId = installed.modrinthVersionId
  if (!modrinthVersionId) {
    throw new Error(
      `resolveForInstance (${loader}): installed entry for project ` +
        `${RESOLUTION_PROJECT_MODRINTH_ID} in "${instanceName}" has a null ` +
        "modrinthVersionId — cannot compare it against the scoped oracle."
    )
  }

  // Ordering comes from the scoped list.
  const expectedNewest = newestInstallCandidate(versions.scoped)
  if (modrinthVersionId !== expectedNewest.id) {
    throw new Error(
      `resolveForInstance (${loader}): installed modrinthVersionId ` +
        `"${modrinthVersionId}" does not match the scoped list's newest ` +
        `entry "${expectedNewest.id}" (published ` +
        `${expectedNewest.datePublished}) — install_latest_modrinth_mod did ` +
        "not pick the build this test's oracle expected."
    )
  }

  // Compatibility comes from the unfiltered list.
  const unfilteredRecord = versions.unfiltered.find(
    (v) => v.id === modrinthVersionId
  )
  if (!unfilteredRecord) {
    throw new Error(
      `resolveForInstance (${loader}): installed version id ` +
        `"${modrinthVersionId}" is not present in the UNFILTERED version ` +
        "list at all — cannot verify compatibility against a record that " +
        "doesn't exist in that oracle."
    )
  }
  if (!unfilteredRecord.gameVersions.includes(MC_VERSION)) {
    throw new Error(
      `resolveForInstance (${loader}): installed version ` +
        `"${modrinthVersionId}" does not declare "${MC_VERSION}" in its ` +
        `unfiltered gameVersions (${JSON.stringify(unfilteredRecord.gameVersions)})` +
        " — the installed build is not actually compatible with this " +
        "instance's Minecraft version."
    )
  }
  if (!unfilteredRecord.loaders.includes(loader)) {
    throw new Error(
      `resolveForInstance (${loader}): installed version ` +
        `"${modrinthVersionId}" does not declare "${loader}" in its ` +
        `unfiltered loaders (${JSON.stringify(unfilteredRecord.loaders)}) — ` +
        "the installed build is not actually compatible with this " +
        "instance's modloader."
    )
  }

  // The loader parsed from the downloaded jar's own manifest, not from a
  // platform API. Filled in later, hence the poll.
  const withLoaders = await waitForModloadersPopulated(
    page,
    instanceName,
    matchesClothConfig
  )
  if (!withLoaders.modloaders.includes(loader)) {
    throw new Error(
      `resolveForInstance (${loader}): jar-parsed modloaders for the ` +
        `installed file are ${JSON.stringify(withLoaders.modloaders)}, ` +
        `expected to include "${loader}" — parsed from the downloaded jar's ` +
        "own manifest, independent of anything either platform's API " +
        "reported."
    )
  }

  await expect(page.locator(byModRow(installed.filename)), {
    message:
      `resolveForInstance (${loader}): mod row for "${installed.filename}" ` +
      `never appeared in "${instanceName}"'s Addons tab`
  }).toBeVisible()

  const diskResult = await verifyModInstalled(modsDir, {
    filename: installed.filename,
    expectedSize: installed.fileSize,
    expectedSha1: installed.sha1 ?? undefined
  })
  if (!diskResult.ok) {
    throw new Error(
      `resolveForInstance (${loader}): disk verification failed:\n` +
        diskResult.problems.map((p) => `  - ${p}`).join("\n")
    )
  }

  return { modrinthVersionId }
}

/**
 * The CurseForge version of `resolveForInstance`. Its `unfiltered` list is
 * already limited to this Minecraft version, so only the loader is checked.
 */
async function resolveForInstanceCurseforge(
  inst: ResolutionInstance,
  loader: ResolutionLoader
): Promise<{ curseforgeFileId: string }> {
  const { page, instanceName, modsDir } = inst

  await openInstanceAddons(page, instanceName)
  await searchForMod(page, {
    platform: "curseforge",
    query: RESOLUTION_PROJECT_QUERY
  })

  // As in resolveForInstance: checks the app's scoped request, decoded rather
  // than substring-matched.
  let scopedRequestUrl: string | undefined
  const onResponse = (r: Response) => {
    // Only `getModFiles` responses; other requests could have a similar input.
    if (!r.url().includes("modplatforms.curseforge.getModFiles")) return
    const input = parseCurseforgeVersionsInput(r.url())
    if (
      input?.modId === CURSEFORGE_PROJECT_ID &&
      input.query.gameVersion === MC_VERSION &&
      input.query.modLoaderType?.toLowerCase() === loader
    ) {
      scopedRequestUrl = r.url()
    }
  }
  page.on("response", onResponse)

  let versions: VersionLists
  try {
    versions = await captureCurseforgeVersions(
      page,
      async () => {
        await openAddonPage(page, RESOLUTION_PROJECT_CURSEFORGE_ID)
        await page.getByRole("tab", { name: "Versions" }).click()
      },
      { projectId: CURSEFORGE_PROJECT_ID, gameVersion: MC_VERSION, loader }
    )
  } finally {
    page.off("response", onResponse)
  }

  if (!scopedRequestUrl) {
    throw new Error(
      `resolveForInstanceCurseforge (${loader}): no ` +
        "modplatforms.curseforge.getModFiles request was observed carrying " +
        `both gameVersion="${MC_VERSION}" and modLoaderType="${loader}" — ` +
        `the scoped request never reached the renderer with ` +
        `"${instanceName}"'s own Minecraft version/loader.`
    )
  }

  await installModIntoInstance(page, { instanceName })

  const mods = await openInstanceAddons(page, instanceName)
  const installed = mods.find(matchesClothConfigCurseforge)
  if (!installed) {
    throw new Error(
      `resolveForInstanceCurseforge (${loader}): instance.getInstanceMods ` +
        `for "${instanceName}" has no entry matching CurseForge project ` +
        `${RESOLUTION_PROJECT_CURSEFORGE_ID} after install (got ` +
        `${JSON.stringify(mods)})`
    )
  }

  const curseforgeFileId = installed.curseforgeFileId
  if (curseforgeFileId == null) {
    throw new Error(
      `resolveForInstanceCurseforge (${loader}): installed entry for ` +
        `CurseForge project ${RESOLUTION_PROJECT_CURSEFORGE_ID} in ` +
        `"${instanceName}" has a null curseforgeFileId — cannot compare it ` +
        "against the scoped oracle."
    )
  }
  const curseforgeFileIdStr = String(curseforgeFileId)

  // Ordering comes from the scoped list.
  const expectedNewest = newestInstallCandidate(versions.scoped)
  if (curseforgeFileIdStr !== expectedNewest.id) {
    throw new Error(
      `resolveForInstanceCurseforge (${loader}): installed curseforgeFileId ` +
        `"${curseforgeFileIdStr}" does not match the scoped list's newest ` +
        `entry "${expectedNewest.id}" (published ` +
        `${expectedNewest.datePublished}) — install_latest_curseforge_mod ` +
        "did not pick the build this test's oracle expected."
    )
  }

  // The unfiltered list is limited to this Minecraft version, so only its
  // loader can fail here; it holds both the Forge and Fabric builds.
  const unfilteredRecord = versions.unfiltered.find(
    (v) => v.id === curseforgeFileIdStr
  )
  if (!unfilteredRecord) {
    throw new Error(
      `resolveForInstanceCurseforge (${loader}): installed file id ` +
        `"${curseforgeFileIdStr}" is not present at all in the ` +
        `game-version-scoped, loader-unfiltered file list for Minecraft ` +
        `${MC_VERSION} — the installed id does not correspond to anything ` +
        "CurseForge serves for this project at this Minecraft version at " +
        "all (this test's oracle may be out of sync with what the app " +
        "actually installed). NOTE: this is a lookup guard, not a " +
        "Minecraft-version compatibility assertion — it cannot by itself " +
        "prove CurseForge's own gameVersion filter is correct, since that " +
        "same filter parameter feeds this oracle's own request too (see " +
        "this function's own doc comment)."
    )
  }
  if (!unfilteredRecord.loaders.includes(loader)) {
    throw new Error(
      `resolveForInstanceCurseforge (${loader}): installed file ` +
        `"${curseforgeFileIdStr}" does not declare "${loader}" in its ` +
        `loader-unfiltered gameVersions-derived loaders ` +
        `(${JSON.stringify(unfilteredRecord.loaders)}) — the installed ` +
        "build is not actually compatible with this instance's modloader."
    )
  }

  // The loader parsed from the downloaded jar, which catches a loader filter
  // CurseForge dropped.
  const withLoaders = await waitForModloadersPopulated(
    page,
    instanceName,
    matchesClothConfigCurseforge
  )
  if (!withLoaders.modloaders.includes(loader)) {
    throw new Error(
      `resolveForInstanceCurseforge (${loader}): jar-parsed modloaders for ` +
        `the installed file are ${JSON.stringify(withLoaders.modloaders)}, ` +
        `expected to include "${loader}" — parsed from the downloaded ` +
        "jar's own manifest, independent of anything either platform's API " +
        "reported."
    )
  }

  await expect(page.locator(byModRow(installed.filename)), {
    message:
      `resolveForInstanceCurseforge (${loader}): mod row for ` +
      `"${installed.filename}" never appeared in "${instanceName}"'s ` +
      "Addons tab"
  }).toBeVisible()

  const diskResult = await verifyModInstalled(modsDir, {
    filename: installed.filename,
    expectedSize: installed.fileSize,
    expectedSha1: installed.sha1 ?? undefined
  })
  if (!diskResult.ok) {
    throw new Error(
      `resolveForInstanceCurseforge (${loader}): disk verification failed:\n` +
        diskResult.problems.map((p) => `  - ${p}`).join("\n")
    )
  }

  return { curseforgeFileId: curseforgeFileIdStr }
}

test.describe("mod resolution", () => {
  // Both fixtures share the same app and page, so naming `installedInstance`
  // here covers `forgeInstance` too.
  test.afterEach(async ({ installedInstance }, testInfo) => {
    await attachCoreLogOnFailure(
      testInfo,
      installedInstance.harness.runtimePath
    )
    await installedInstance.page
      .locator(byTestId(TEST_IDS.navbarLogo))
      .click({ timeout: 5_000 })
      .catch(() => {})
    await ensureLibraryInteractive(installedInstance.page)
  })

  const TEST_TITLE =
    "resolves the newest compatible Modrinth build for each instance's loader"

  test(TEST_TITLE, async ({ installedInstance, forgeInstance }) => {
    const resolvedIds: Partial<Record<ResolutionLoader, string>> = {}

    await withCleanup(
      async () => {
        // Both instances share one page, so they run one after the other.
        const targets: {
          loader: ResolutionLoader
          inst: ResolutionInstance
        }[] = [
          { loader: "fabric", inst: installedInstance },
          { loader: "forge", inst: forgeInstance }
        ]

        for (const { loader, inst } of targets) {
          const { modrinthVersionId } = await resolveForInstance(inst, loader)
          resolvedIds[loader] = modrinthVersionId
        }

        // If the core dropped the loader filter, both instances would get the
        // newest build overall. Together with the jar's `modloaders`, this is
        // what catches it.
        if (resolvedIds.fabric === resolvedIds.forge) {
          throw new Error(
            `"${TEST_TITLE}": both the Fabric and Forge instances resolved to ` +
              `the same Modrinth version id ("${resolvedIds.fabric}"). Cloth ` +
              "Config API publishes 4 distinct Forge version " +
              "ids and 4 distinct Fabric version ids at Minecraft 1.20.1, " +
              "fully disjoint, so this is not expected " +
              "from the fixture project itself. Likely causes, in order: (1) " +
              "a real regression in install_latest_modrinth_mod's loader " +
              "filter, or (2) — only if this project is ever swapped out — " +
              "the replacement shipping one universal jar for both loaders " +
              "instead of separate per-loader builds, which would make this " +
              "a fixture-choice problem rather than a product one."
          )
        }
      },
      async (alreadyFailed) => {
        // Both instances are cleaned up however far the body got;
        // `cleanupInstalledMod` re-reads what is installed.
        const cleanupErrors: unknown[] = []
        try {
          await cleanupInstalledMod(
            installedInstance.page,
            installedInstance.instanceName,
            installedInstance.modsDir,
            matchesClothConfig,
            `"${TEST_TITLE}" (Fabric instance)`
          )
        } catch (cleanupError) {
          cleanupErrors.push(cleanupError)
        }
        try {
          await cleanupInstalledMod(
            forgeInstance.page,
            forgeInstance.instanceName,
            forgeInstance.modsDir,
            matchesClothConfig,
            `"${TEST_TITLE}" (Forge instance)`
          )
        } catch (cleanupError) {
          cleanupErrors.push(cleanupError)
        }

        // Throws only over a passing body; otherwise logs each error.
        for (const cleanupError of cleanupErrors) {
          reportCleanupFailure(
            cleanupError,
            alreadyFailed,
            `cleanup for "${TEST_TITLE}" also failed:`
          )
        }
      }
    )
  })

  const TEST_TITLE_CURSEFORGE =
    "resolves the newest compatible CurseForge build for each instance's loader"

  test(TEST_TITLE_CURSEFORGE, async ({ installedInstance, forgeInstance }) => {
    const resolvedIds: Partial<Record<ResolutionLoader, string>> = {}

    await withCleanup(
      async () => {
        // Both instances share one page, so they run one after the other.
        const targets: {
          loader: ResolutionLoader
          inst: ResolutionInstance
        }[] = [
          { loader: "fabric", inst: installedInstance },
          { loader: "forge", inst: forgeInstance }
        ]

        for (const { loader, inst } of targets) {
          const { curseforgeFileId } = await resolveForInstanceCurseforge(
            inst,
            loader
          )
          resolvedIds[loader] = curseforgeFileId
        }

        // `install_latest_curseforge_mod` trusts CurseForge's loader filter.
        // If that filter broke, both instances would get the same file;
        // together with the jar's `modloaders`, this catches it.
        if (resolvedIds.fabric === resolvedIds.forge) {
          throw new Error(
            `"${TEST_TITLE_CURSEFORGE}": both the Fabric and Forge instances ` +
              `resolved to the same CurseForge file id ("${resolvedIds.fabric}"). ` +
              "Cloth Config API publishes 4 distinct Forge " +
              "file ids and 4 distinct Fabric file ids at Minecraft 1.20.1, " +
              "fully disjoint, so this is not expected " +
              "from the fixture project itself. Likely causes, in order: (1) " +
              "a real regression in install_latest_curseforge_mod's use of " +
              "CurseForge's own modLoaderType filter, or (2) — only if this " +
              "project is ever swapped out — the replacement shipping one " +
              "universal file for both loaders instead of separate per-loader " +
              "builds, which would make this a fixture-choice problem rather " +
              "than a product one."
          )
        }
      },
      async (alreadyFailed) => {
        // Both instances are cleaned up however far the body got.
        const cleanupErrors: unknown[] = []
        try {
          await cleanupInstalledMod(
            installedInstance.page,
            installedInstance.instanceName,
            installedInstance.modsDir,
            matchesClothConfigCurseforge,
            `"${TEST_TITLE_CURSEFORGE}" (Fabric instance)`
          )
        } catch (cleanupError) {
          cleanupErrors.push(cleanupError)
        }
        try {
          await cleanupInstalledMod(
            forgeInstance.page,
            forgeInstance.instanceName,
            forgeInstance.modsDir,
            matchesClothConfigCurseforge,
            `"${TEST_TITLE_CURSEFORGE}" (Forge instance)`
          )
        } catch (cleanupError) {
          cleanupErrors.push(cleanupError)
        }

        // Throws only over a passing body; otherwise logs each error.
        for (const cleanupError of cleanupErrors) {
          reportCleanupFailure(
            cleanupError,
            alreadyFailed,
            `cleanup for "${TEST_TITLE_CURSEFORGE}" also failed:`
          )
        }
      }
    )
  })

  const TEST_TITLE_UPDATE =
    "updates to the newest compatible build and then reports no further update"

  /**
   * Modrinth's update path (`find_mod_update`), checked against
   * `newestUpdateCandidate`. Fabric only: it needs the Versions tab, and one
   * loader is enough.
   */
  test(TEST_TITLE_UPDATE, async ({ installedInstance }) => {
    const { page, instanceName, modsDir } = installedInstance

    await withCleanup(
      async () => {
        await openInstanceAddons(page, instanceName)
        await searchForMod(page, {
          platform: "modrinth",
          query: RESOLUTION_PROJECT_QUERY
        })

        // One capture serves both the older-build pick and the ordering check
        // later: opening the Versions tab again may not send a new request.
        const versions = await captureModrinthVersions(
          page,
          RESOLUTION_PROJECT_MODRINTH_ID,
          async () => {
            await openAddonPage(page, RESOLUTION_PROJECT_MODRINTH_ID)
            await page.getByRole("tab", { name: "Versions" }).click()
          },
          { gameVersion: MC_VERSION, loader: "fabric" }
        )

        const older = pickOlderVersion(
          versions.scoped.map((v) => ({
            fileId: v.id,
            datePublished: v.datePublished
          }))
        )
        await installAddonVersion(page, older)

        const mods = await openInstanceAddons(page, instanceName)
        const installed = mods.find(matchesClothConfig)
        if (!installed) {
          throw new Error(
            `"${TEST_TITLE_UPDATE}": instance.getInstanceMods has no entry ` +
              `matching project ${RESOLUTION_PROJECT_MODRINTH_ID} after ` +
              `installing the deliberately-older build (version id ` +
              `${older.fileId})`
          )
        }

        // The older build must be on disk before the update.
        const installedResult = await verifyModInstalled(modsDir, {
          filename: installed.filename,
          expectedSize: installed.fileSize,
          expectedSha1: installed.sha1 ?? undefined
        })
        if (!installedResult.ok) {
          throw new Error(
            `"${TEST_TITLE_UPDATE}": older-build disk verification failed:\n` +
              installedResult.problems.map((p) => `  - ${p}`).join("\n")
          )
        }

        // Throws unless `hasUpdate` turns true. With
        // `waitForModUpdateToClear` at the end, this sees `hasUpdate` go from
        // true to false on the same mod.
        await waitForModUpdateAvailable(page, instanceName, matchesClothConfig)

        // Returns only once the file name changed; which build it moved to is
        // checked next.
        const updated = await updateModViaRow(page, instanceName, {
          oldFilename: installed.filename,
          matches: matchesClothConfig
        })

        // Ordering comes from the scoped list, through newestUpdateCandidate
        // (the newest stable build under the default channels). A mismatch
        // prints the whole list, since the core's own list can't be seen.
        const expected = newestUpdateCandidate(versions.scoped)
        if (updated.modrinthVersionId !== expected.id) {
          throw new Error(
            `"${TEST_TITLE_UPDATE}": updated modrinthVersionId ` +
              `"${updated.modrinthVersionId}" does not match ` +
              `newestUpdateCandidate(scoped)'s "${expected.id}" (published ` +
              `${expected.datePublished}, channel ${expected.channel}) — ` +
              "find_mod_update did not pick the build this test's oracle " +
              "expected. Full scoped candidate list: " +
              JSON.stringify(
                versions.scoped.map((c) => ({
                  id: c.id,
                  datePublished: c.datePublished,
                  channel: c.channel
                }))
              )
          )
        }

        const updatedResult = await verifyModInstalled(modsDir, {
          filename: updated.filename,
          expectedSize: updated.fileSize,
          expectedSha1: updated.sha1 ?? undefined
        })
        if (!updatedResult.ok) {
          throw new Error(
            `"${TEST_TITLE_UPDATE}": updated-build disk verification ` +
              "failed:\n" +
              updatedResult.problems.map((p) => `  - ${p}`).join("\n")
          )
        }

        // The installer deletes the replaced file once the new one lands.
        const remaining = await listModFiles(modsDir)
        if (remaining.includes(installed.filename)) {
          throw new Error(
            `"${TEST_TITLE_UPDATE}": the pre-update file ` +
              `"${installed.filename}" is still present in ${modsDir} after ` +
              `updating to "${updated.filename}" (found: ` +
              `${JSON.stringify(remaining)})`
          )
        }

        // Nothing newer is left, so `hasUpdate` must return to false.
        await waitForModUpdateToClear(page, instanceName, matchesClothConfig)
      },
      async () => {
        await cleanupInstalledMod(
          page,
          instanceName,
          modsDir,
          matchesClothConfig,
          `"${TEST_TITLE_UPDATE}"`
        )
      },
      `cleanup for "${TEST_TITLE_UPDATE}" also failed:`
    )
  })

  const TEST_TITLE_CONVERGE =
    "install-latest and update converge on the same build"

  /**
   * Install-latest and install-older-then-update must end on the same build.
   * Both ids are observed from the app, not predicted, and nothing is reused
   * from the update test.
   */
  test(TEST_TITLE_CONVERGE, async ({ installedInstance }) => {
    const { page, instanceName, modsDir } = installedInstance

    await withCleanup(
      async () => {
        // Install latest with the add-on page's main button.
        await openInstanceAddons(page, instanceName)
        await searchForMod(page, {
          platform: "modrinth",
          query: RESOLUTION_PROJECT_QUERY
        })
        await openAddonPage(page, RESOLUTION_PROJECT_MODRINTH_ID)
        await installModIntoInstance(page, { instanceName })

        let mods = await openInstanceAddons(page, instanceName)
        let installed = mods.find(matchesClothConfig)
        if (!installed) {
          throw new Error(
            `"${TEST_TITLE_CONVERGE}": instance.getInstanceMods has no entry ` +
              `matching project ${RESOLUTION_PROJECT_MODRINTH_ID} after ` +
              "installing latest"
          )
        }
        const installLatestId = installed.modrinthVersionId
        if (!installLatestId) {
          throw new Error(
            `"${TEST_TITLE_CONVERGE}": install-latest entry for project ` +
              `${RESOLUTION_PROJECT_MODRINTH_ID} has a null modrinthVersionId`
          )
        }

        // Remove it so the second half starts from a clean instance.
        await deleteModViaUi(page, installed.filename)

        // A fresh visit to the add-on page and its Versions tab. No channel data
        // is needed, so `openAddonVersions` is enough.
        await openInstanceAddons(page, instanceName)
        await searchForMod(page, {
          platform: "modrinth",
          query: RESOLUTION_PROJECT_QUERY
        })
        await openAddonPage(page, RESOLUTION_PROJECT_MODRINTH_ID)

        const versions = await openAddonVersions(page)
        const older = pickOlderVersion(versions)
        await installAddonVersion(page, older)

        mods = await openInstanceAddons(page, instanceName)
        installed = mods.find(matchesClothConfig)
        if (!installed) {
          throw new Error(
            `"${TEST_TITLE_CONVERGE}": instance.getInstanceMods has no entry ` +
              `matching project ${RESOLUTION_PROJECT_MODRINTH_ID} after ` +
              `installing the deliberately-older build (version id ` +
              `${older.fileId})`
          )
        }

        await waitForModUpdateAvailable(page, instanceName, matchesClothConfig)

        const updated = await updateModViaRow(page, instanceName, {
          oldFilename: installed.filename,
          matches: matchesClothConfig
        })
        const updateId = updated.modrinthVersionId
        if (!updateId) {
          throw new Error(
            `"${TEST_TITLE_CONVERGE}": updated entry for project ` +
              `${RESOLUTION_PROJECT_MODRINTH_ID} has a null modrinthVersionId`
          )
        }

        // Both paths prefer the newest stable build, and Cloth Config API's
        // 1.20.1 builds are all stable, so they must agree.
        if (installLatestId !== updateId) {
          throw new Error(
            `"${TEST_TITLE_CONVERGE}": install-latest resolved ` +
              `"${installLatestId}" but the update path resolved a ` +
              `different build, "${updateId}". Both paths prefer the ` +
              "newest STABLE build, and Cloth Config API's 1.20.1 line is " +
              "stable-only, so they have to agree — treat this as a product " +
              "finding to triage first, not a harness defect to patch."
          )
        }
      },
      async () => {
        await cleanupInstalledMod(
          page,
          instanceName,
          modsDir,
          matchesClothConfig,
          `"${TEST_TITLE_CONVERGE}"`
        )
      },
      `cleanup for "${TEST_TITLE_CONVERGE}" also failed:`
    )
  })
})
