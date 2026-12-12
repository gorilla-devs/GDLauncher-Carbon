import { verifyLegacyForgeRuntime } from "./helpers/loaderArtifact.js"
import type { Page } from "playwright"
import { expect, test } from "./fixtures/index.js"
import { attachCoreLogOnFailure } from "./fixtures/electronApp.js"
import {
  byInstanceName,
  byLoader,
  byTestId,
  TEST_IDS
} from "./helpers/selectors.js"
import {
  createInstanceViaUi,
  deleteInstanceViaUi,
  deriveLoaderVersionSeed,
  ensureLibraryInteractive,
  pickSeededOption,
  resolveLoaderVersionSeed,
  waitForInstallComplete,
  type Loader
} from "./helpers/instances.js"
import {
  verifyCachedVanillaInstall,
  verifyLibrariesPresent
} from "./helpers/installVerify.js"
import {
  mavenCoordinateToPath,
  requiredLibraryPaths
} from "./helpers/processorOutputs.js"
import {
  readPartialVersionInfo,
  readVersionInfo,
  type CachedLoaderLibrary
} from "./helpers/versionCache.js"
import { withCleanup } from "./helpers/cleanup.js"

// The same seed `globalSetup.ts` printed for the vanilla matrix.
const SEED = process.env.E2E_VERSION_SEED ?? "<unset>"

/**
 * NeoForge runs on its newest Minecraft version. `expectsProcessorArtifacts`
 * says whether processor outputs are expected; Fabric and Quilt have no
 * processors, so their loader jar is checked instead.
 */
const MATRIX: {
  loader: Loader
  mcVersion?: string
  expectsProcessorArtifacts?: boolean
}[] = [
  { loader: "forge", mcVersion: "1.20.1", expectsProcessorArtifacts: true },
  { loader: "forge", mcVersion: "1.12.2", expectsProcessorArtifacts: false },
  { loader: "neoforge", expectsProcessorArtifacts: true },
  { loader: "fabric", mcVersion: "1.20.1" },
  { loader: "quilt", mcVersion: "1.20.1" }
]

/** The placeholder `gameVersions` id Fabric and Quilt list their loader builds
 *  under, since those don't depend on the Minecraft version. Same as
 *  `DUMMY_META_VERSION` in `Custom.tsx`. */
const DUMMY_META_VERSION = "${gdlauncher.gameVersion}"

const RSPC_QUERY_KEY: Record<Loader, string> = {
  forge: "mc.getForgeVersions",
  neoforge: "mc.getNeoforgeVersions",
  fabric: "mc.getFabricVersions",
  quilt: "mc.getQuiltVersions"
}

interface LoaderManifestVersion {
  id: string
  stable: boolean
  loaders: { id: string }[]
}

interface LoaderManifest {
  gameVersions: LoaderManifestVersion[]
}

/**
 * Opens the creation modal, selects `loader`, and returns the
 * `mc.get<Loader>Versions` response the app's dropdown is built from: every
 * Minecraft version the loader supports. Closes the modal again.
 */
async function fetchLoaderManifest(
  page: Page,
  loader: Loader
): Promise<LoaderManifest> {
  await page.click(byTestId(TEST_IDS.addInstance))
  await page.click(byTestId(TEST_IDS.instanceCreationCustomTab))

  const queryKey = RSPC_QUERY_KEY[loader]
  const responsePromise = page.waitForResponse((response) =>
    response.url().includes(`/rspc/${queryKey}`)
  )
  await page.click(byLoader(loader))
  const response = await responsePromise

  if (!response.ok()) {
    throw new Error(
      `${queryKey} returned ${response.status()} while probing for ` +
        `${loader}'s manifest — cannot resolve loader versions without it`
    )
  }

  // The body is an rspc envelope, `{ result: { type, data } }`; errors come as
  // `type: "error"`, not as an HTTP status.
  const envelope = (await response.json()) as {
    result?: { type?: string; data?: unknown }
  }
  if (envelope.result?.type === "error") {
    throw new Error(
      `${queryKey} returned an rspc error while probing for ${loader}'s ` +
        `manifest: ${JSON.stringify(envelope.result.data)}`
    )
  }

  const manifest = envelope.result?.data as LoaderManifest | undefined
  if (!manifest || !Array.isArray(manifest.gameVersions)) {
    throw new Error(
      `${queryKey} response has no "result.data.gameVersions" array — ` +
        `cannot resolve ${loader}'s manifest (got ${JSON.stringify(envelope)})`
    )
  }

  await ensureLibraryInteractive(page)
  return manifest
}

/**
 * The Minecraft version to install `loader` against: `pinned` if the matrix
 * entry gave one, otherwise (NeoForge) the newest one `manifest` lists.
 *
 * The list comes newest first, as `Custom.tsx` also assumes.
 */
function resolveMcVersion(
  entry: { loader: Loader; mcVersion?: string },
  manifest: LoaderManifest
): string {
  if (entry.mcVersion) return entry.mcVersion

  const newest = manifest.gameVersions[0]?.id
  if (!newest) {
    throw new Error(
      `${entry.loader}'s manifest has no gameVersions — cannot resolve ` +
        '"newest supported" for the matrix entry that omits a pinned version'
    )
  }
  return newest
}

/**
 * The loader builds `manifest` offers for `mcVersion`, as `Custom.tsx` computes
 * them. Fabric and Quilt list builds under `DUMMY_META_VERSION`, but only for a
 * Minecraft version their manifest has.
 */
function offeredLoaderVersions(
  manifest: LoaderManifest,
  loader: Loader,
  mcVersion: string
): string[] {
  if (loader === "fabric" || loader === "quilt") {
    const supported = manifest.gameVersions.some((v) => v.id === mcVersion)
    if (!supported) return []
    return (
      manifest.gameVersions
        .find((v) => v.id === DUMMY_META_VERSION)
        ?.loaders.map((l) => l.id) ?? []
    )
  }

  return (
    manifest.gameVersions
      .find((v) => v.id === mcVersion)
      ?.loaders.map((l) => l.id) ?? []
  )
}

/**
 * The maven `group:artifact` of each loader's own jar. The cached
 * `libraries` list has one entry for it, at the installed loader version.
 */
const LOADER_LIBRARY_ARTIFACT: Record<"fabric" | "quilt", string> = {
  fabric: "net.fabricmc:fabric-loader",
  quilt: "org.quiltmc:quilt-loader"
}

/**
 * The `libraries/`-relative path of `loader`'s jar for `loaderVersion`, from
 * the cached loader JSON. Nothing else in the suite writes there, so finding
 * the file proves this install, unlike the shared client jar and assets.
 */
function findLoaderLibraryPath(
  libraries: CachedLoaderLibrary[] | undefined,
  loader: "fabric" | "quilt",
  loaderVersion: string
): string {
  const expectedCoordinate = `${LOADER_LIBRARY_ARTIFACT[loader]}:${loaderVersion}`
  const match = (libraries ?? []).find((lib) => lib.name === expectedCoordinate)
  if (!match) {
    throw new Error(
      `cached ${loader} loader-version JSON for "${loaderVersion}" has no ` +
        `"${expectedCoordinate}" library — cannot verify the loader jar ` +
        "itself was installed"
    )
  }

  const relativePath = mavenCoordinateToPath(match.name)
  if (!relativePath) {
    throw new Error(
      `"${match.name}" (the ${loader} loader library) did not parse as a ` +
        "maven coordinate — cannot derive its expected library path"
    )
  }
  return relativePath
}

test.describe("loader install matrix", () => {
  // The worker-scoped fixture gets no per-test `TestInfo`; `afterEach` gets both.
  test.afterEach(async ({ authenticatedApp }, testInfo) => {
    await attachCoreLogOnFailure(testInfo, authenticatedApp.harness.runtimePath)
    await ensureLibraryInteractive(authenticatedApp.page)
  })

  for (const entry of MATRIX) {
    const name = `gdl-e2e-${entry.loader}-${entry.mcVersion ?? "newest"}`

    test(`installs ${entry.loader} on Minecraft ${
      entry.mcVersion ?? "(newest supported)"
    } (seed ${SEED})`, async ({ authenticatedApp }) => {
      const { page } = authenticatedApp
      const baseSeed = resolveLoaderVersionSeed()

      await withCleanup(
        async () => {
          const manifest = await fetchLoaderManifest(page, entry.loader)
          const mcVersion = resolveMcVersion(entry, manifest)
          const offered = offeredLoaderVersions(
            manifest,
            entry.loader,
            mcVersion
          )
          if (offered.length === 0) {
            throw new Error(
              `${entry.loader} offers no loader-version builds for Minecraft ` +
                `${mcVersion} per its own manifest — cannot seed a pick`
            )
          }
          const loaderVersion = pickSeededOption(
            offered,
            deriveLoaderVersionSeed(baseSeed, entry.loader, mcVersion)
          )

          // The loader version is only known at run time, so it is logged; with
          // `E2E_VERSION_SEED` it reproduces the run.
          console.log(
            `[loaderInstall] ${entry.loader} / Minecraft ${mcVersion}: ` +
              `chosen loader version = ${loaderVersion} (seed ${baseSeed})`
          )

          await createInstanceViaUi(page, {
            name,
            version: mcVersion,
            loader: entry.loader,
            loaderVersion
          })
          await waitForInstallComplete(page, name)

          // Not launched: real Minecraft rejects the mock account's entitlement.
          const tile = page.locator(byInstanceName(name))
          await expect(tile).toHaveAttribute("data-instance-state", "inactive")
          await expect(tile).not.toHaveAttribute("data-instance-failed", "true")
          await expect(
            tile.locator(byTestId(TEST_IDS.instancePlay))
          ).toBeVisible()

          // The vanilla client jar and assets on disk. These may be left over
          // from the vanilla matrix; the loader check below is what proves
          // this install.
          const cachedVersion = readVersionInfo(
            authenticatedApp.harness.runtimePath,
            mcVersion
          )
          const { problems: diskProblems } = await verifyCachedVanillaInstall(
            authenticatedApp.harness.runtimePath,
            mcVersion,
            cachedVersion
          )
          if (diskProblems.length > 0) {
            throw new Error(
              `disk verification failed for ${entry.loader} on Minecraft ` +
                `${mcVersion}:\n` +
                diskProblems.map((problem) => `  - ${problem}`).join("\n")
            )
          }

          // Forge and NeoForge processors write patched client jars into
          // libraries/ at paths derived from the loader JSON. Fabric and Quilt
          // have no processors and take the `else` branch.
          if (entry.loader === "forge" || entry.loader === "neoforge") {
            const cacheId = `${entry.loader}-${loaderVersion}`
            const cached = readPartialVersionInfo(
              authenticatedApp.harness.runtimePath,
              cacheId
            )
            const required = requiredLibraryPaths(
              cached.processors ?? [],
              cached.data
            )

            console.log(
              `[loaderInstall] ${cacheId}: ${required.length} required ` +
                "processor artifact(s) derived from its cached loader JSON"
            )

            // State the expected count so an empty derivation fails too.
            if (entry.expectsProcessorArtifacts) {
              expect(
                required.length,
                `expected ${cacheId} to declare at least one client ` +
                  "processor artifact (Forge 1.20.1 and NeoForge both run " +
                  "processors) — derived zero. Either the install profile " +
                  "genuinely stopped declaring any (a real finding, worth " +
                  "reporting), or requiredLibraryPaths mis-derived the set " +
                  "from a JSON shape it doesn't handle (check " +
                  "processorOutputsGolden.test.ts against a fresh live fetch " +
                  "of this build)."
              ).toBeGreaterThan(0)
            } else {
              expect(
                required.length,
                `expected ${cacheId} to declare zero client processor ` +
                  "artifacts (pre-flattening Forge ships " +
                  '"processors":[],"data":{} — confirmed live), but derived ' +
                  `${required.length}. This build gaining processors is a ` +
                  "real finding, not a harness bug — do not relax this back " +
                  "to > 0 without confirming what changed."
              ).toBe(0)
              const runtimeArtifact = await verifyLegacyForgeRuntime(
                authenticatedApp.harness.runtimePath,
                cacheId,
                loaderVersion,
                cached
              )
              expect(
                runtimeArtifact.problems,
                "selected legacy Forge runtime artifact"
              ).toEqual([])
            }

            const result = await verifyLibrariesPresent(
              authenticatedApp.harness.runtimePath,
              required.map((r) => r.relativePath)
            )
            if (!result.ok) {
              throw new Error(
                `processor-generated libraries missing after installing ` +
                  `${cacheId}:\n` +
                  result.problems.map((problem) => `  - ${problem}`).join("\n")
              )
            }
          } else {
            // Fabric and Quilt: the loader jar at the installed version's
            // path, which only this install writes.
            const cacheId = `${entry.loader}-${loaderVersion}`
            const cached = readPartialVersionInfo(
              authenticatedApp.harness.runtimePath,
              cacheId
            )
            const loaderLibraryPath = findLoaderLibraryPath(
              cached.libraries,
              entry.loader,
              loaderVersion
            )

            const result = await verifyLibrariesPresent(
              authenticatedApp.harness.runtimePath,
              [loaderLibraryPath]
            )
            if (!result.ok) {
              throw new Error(
                `${entry.loader} loader library missing after installing ` +
                  `${cacheId}:\n` +
                  result.problems.map((problem) => `  - ${problem}`).join("\n")
              )
            }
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
