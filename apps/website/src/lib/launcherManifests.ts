import yaml from "js-yaml"

/**
 * Launcher version and per-OS download URLs, read from the release manifests.
 * Prerendered pages read them at build time; the `/download/[os]` worker
 * route reads them on first use and memoizes them for its isolate. Only
 * successes are memoized, per OS: an isolate outlives many requests, so a
 * cached failure would break download buttons until it is recycled.
 */
interface Manifest {
  version?: string
  path?: string
}

const MANIFEST_URL = {
  windows: "https://cdn-raw.gdl.gg/launcher/latest.yml",
  mac: "https://cdn-raw.gdl.gg/launcher/latest-mac.yml",
  linux: "https://cdn-raw.gdl.gg/launcher/latest-linux.yml"
} as const

export type DownloadOs = keyof typeof MANIFEST_URL

const FALLBACK_VERSION = "latest"

const manifests = new Map<DownloadOs, Manifest>()

async function getManifest(os: DownloadOs): Promise<Manifest | null> {
  const memoized = manifests.get(os)
  if (memoized) return memoized

  try {
    const res = await fetch(MANIFEST_URL[os])
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const manifest = yaml.load(await res.text()) as Manifest
    if (
      typeof manifest?.path !== "string" ||
      typeof manifest?.version !== "string"
    ) {
      throw new Error(`Malformed ${os} launcher manifest`)
    }
    manifests.set(os, manifest)
    return manifest
  } catch (e) {
    console.error(`Failed to read the ${os} launcher manifest`, e)
    return null
  }
}

/** Installer URL for `os`, or null when its manifest can't be read. */
export async function getDownloadUrl(os: DownloadOs): Promise<string | null> {
  const manifest = await getManifest(os)
  if (!manifest?.path) return null

  // The mac manifest reports a .zip path because that's what electron-updater
  // tracks for delta updates, but the installer users want is the .dmg sitting
  // next to it at the same base name.
  const path =
    os === "mac" && manifest.path.endsWith(".zip")
      ? manifest.path.replace(/\.zip$/, ".dmg")
      : manifest.path

  return `https://cdn-raw.gdl.gg/launcher/${path}`
}

/** Released launcher version, or "latest" when the manifest can't be read. */
export async function getLauncherVersion(): Promise<string> {
  const manifest = await getManifest("windows")
  return manifest?.version ?? FALLBACK_VERSION
}
