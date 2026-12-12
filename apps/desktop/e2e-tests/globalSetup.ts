import { pathToFileURL } from "node:url"
import {
  PINNED_VERSIONS,
  encodeMatrix,
  pickMatrix,
  type ManifestVersion
} from "./versionMatrix.js"

const MANIFEST_URL =
  "https://launchermeta.mojang.com/mc/game/version_manifest_v2.json"

async function fetchManifest(): Promise<ManifestVersion[]> {
  const res = await fetch(MANIFEST_URL)
  if (!res.ok) {
    throw new Error(
      `version manifest fetch failed: ${res.status} ${res.statusText}`
    )
  }
  const body = (await res.json()) as { versions?: ManifestVersion[] }
  if (!Array.isArray(body.versions) || body.versions.length === 0) {
    throw new Error("version manifest contained no versions")
  }
  return body.versions
}

function resolveSeed(): number {
  const raw = process.env.E2E_VERSION_SEED
  if (raw === undefined || raw === "") {
    // Not crypto: it only has to vary between runs and be printable.
    return Math.floor(Date.now() % 2147483647)
  }
  const parsed = Number.parseInt(raw, 10)
  if (!Number.isFinite(parsed)) {
    throw new Error(`E2E_VERSION_SEED is not an integer: ${raw}`)
  }
  return parsed
}

function resolveRandomCount(): number {
  const raw = process.env.E2E_VERSION_RANDOM_COUNT
  if (raw === undefined || raw === "") return 2
  const parsed = Number.parseInt(raw, 10)
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(
      `E2E_VERSION_RANDOM_COUNT is not a non-negative integer: ${raw}`
    )
  }
  return parsed
}

async function globalSetup(): Promise<void> {
  const seed = resolveSeed()
  const randomCount = resolveRandomCount()
  const manifest = await fetchManifest()
  const matrix = pickMatrix(manifest, { seed, randomCount })

  process.env.E2E_VERSION_SEED = String(seed)
  process.env.E2E_VERSION_MATRIX = encodeMatrix(matrix)

  // `pickMatrix` drops pinned ids the manifest lacks. Report them, since a
  // missing boundary version shrinks coverage with nothing else saying so.
  const presentPinnedIds = new Set(
    matrix.filter((e) => e.source === "pinned").map((e) => e.id)
  )
  const missingPinnedIds = PINNED_VERSIONS.filter(
    (id) => !presentPinnedIds.has(id)
  )

  // A failing run must be replayable from its output via E2E_VERSION_SEED.
  console.log(
    [
      "",
      "  e2e version matrix",
      `  seed: ${seed}   (replay with E2E_VERSION_SEED=${seed})`,
      ...matrix.map((e) => `    - ${e.id} (${e.source})`),
      ...missingPinnedIds.map(
        (id) =>
          `    ⚠ pinned version ${id} missing from the manifest — matrix is short by 1`
      ),
      ""
    ].join("\n")
  )
}

export default globalSetup

// Runs only when invoked directly (`pnpm exec tsx e2e-tests/globalSetup.ts`)
// to print the matrix; `playwright test --list` skips global setup.
// `pathToFileURL` because on Windows `process.argv[1]` is a backslash path.
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  void globalSetup()
}
