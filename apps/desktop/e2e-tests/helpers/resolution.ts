/**
 * Which build the app should pick, without Playwright so it can be unit
 * tested. Install and update choose differently, hence two predicates.
 */

export type ModChannel = "alpha" | "beta" | "stable"

/** Matches `ModChannel` in `crates/carbon_platforms`: Alpha = 0, Beta, Stable. */
const CHANNEL_RANK: Record<ModChannel, number> = {
  alpha: 0,
  beta: 1,
  stable: 2
}

/** The order `AppConfiguration.modChannels` ships by default:
 *  `'stable:true,beta:true,alpha:true'`, all three allowing updates. */
const DEFAULT_CHANNEL_ORDER: ModChannel[] = ["stable", "beta", "alpha"]

export interface ResolutionCandidate {
  /** A Modrinth version id, or a CurseForge file id as a string. */
  id: string
  /** ISO 8601. Modrinth `date_published`, CurseForge `fileDate`. */
  datePublished: string
  channel: ModChannel
  /** Minecraft versions this build declares. */
  gameVersions: string[]
  /** Loaders this build declares, lowercased. */
  loaders: string[]
}

/** The ordering the predicates use, for failure messages and tests. */
export function sortNewestFirst(
  candidates: ResolutionCandidate[]
): ResolutionCandidate[] {
  return [...candidates].sort(
    (a, b) => Date.parse(b.datePublished) - Date.parse(a.datePublished)
  )
}

/**
 * Throws when more than one candidate shares `sorted[0]`'s publish date:
 * the app picks either, so asserting on one would pass half the time.
 */
function assertUnambiguous(
  sorted: ResolutionCandidate[],
  label: string
): ResolutionCandidate {
  const top = Date.parse(sorted[0].datePublished)
  const tied = sorted.filter((c) => Date.parse(c.datePublished) === top)
  if (tied.length > 1) {
    throw new Error(
      `${label}: ${tied.length} candidates share the newest publish date ` +
        `(${sorted[0].datePublished}): ${tied.map((c) => c.id).join(", ")} — ` +
        `"newest" is ambiguous here, so asserting on either would be a coin flip`
    )
  }
  return sorted[0]
}

/**
 * What install picks: the newest release, else the newest beta, else the
 * newest alpha (`dependency::latest_build`, used by
 * `install_latest_modrinth_mod` and `install_latest_curseforge_mod`).
 * Candidates must already be filtered to the loader the install would take.
 */
export function newestInstallCandidate(
  candidates: ResolutionCandidate[]
): ResolutionCandidate {
  if (candidates.length === 0) {
    throw new Error("newestInstallCandidate: candidate list is empty")
  }

  const sorted = sortNewestFirst(candidates)
  for (const channel of DEFAULT_CHANNEL_ORDER) {
    const onChannel = sorted.filter((c) => c.channel === channel)
    if (onChannel.length > 0) {
      return assertUnambiguous(
        onChannel,
        `newestInstallCandidate (${channel} pass)`
      )
    }
  }

  throw new Error(
    "newestInstallCandidate: no candidate is on a known channel — " +
      `channels present: ${[...new Set(candidates.map((c) => c.channel))].join(", ")}`
  )
}

/**
 * What update picks: `find_mod_update` sorts newest first and walks the
 * allowed channels in order, taking the first candidate at or above each
 * channel's level. With the default list that is the newest stable build,
 * then beta, then alpha.
 */
export function newestUpdateCandidate(
  candidates: ResolutionCandidate[]
): ResolutionCandidate {
  if (candidates.length === 0) {
    throw new Error("newestUpdateCandidate: candidate list is empty")
  }

  const sorted = sortNewestFirst(candidates)
  for (const channel of DEFAULT_CHANNEL_ORDER) {
    const eligible = sorted.filter(
      (c) => CHANNEL_RANK[c.channel] >= CHANNEL_RANK[channel]
    )
    if (eligible.length > 0) {
      return assertUnambiguous(
        eligible,
        `newestUpdateCandidate (${channel} pass)`
      )
    }
  }

  throw new Error(
    "newestUpdateCandidate: no candidate matched any allowed channel — " +
      `channels present: ${[...new Set(candidates.map((c) => c.channel))].join(", ")}`
  )
}

/** Modrinth `version_type` -> channel. Throws on an unknown value rather
 *  than picking a default. */
export function modrinthChannel(versionType: string): ModChannel {
  switch (versionType.toLowerCase()) {
    case "release":
      return "stable"
    case "beta":
      return "beta"
    case "alpha":
      return "alpha"
    default:
      throw new Error(
        `modrinthChannel: unrecognised version_type "${versionType}"`
      )
  }
}

/**
 * CurseForge `releaseType` -> channel. It arrives as a string even though the
 * Rust `ReleaseType` is `#[repr(i32)]`; a number throws instead of mapping to
 * a channel.
 */
export function curseforgeChannel(releaseType: string): ModChannel {
  if (typeof releaseType !== "string") {
    throw new Error(
      `curseforgeChannel: expected a string releaseType, got ` +
        `${typeof releaseType} (${String(releaseType)}) — the wire ` +
        "representation has changed and the mapping must be re-confirmed"
    )
  }
  switch (releaseType.toLowerCase()) {
    case "stable":
      return "stable"
    case "beta":
      return "beta"
    case "alpha":
      return "alpha"
    default:
      throw new Error(
        `curseforgeChannel: unrecognised releaseType "${releaseType}"`
      )
  }
}
