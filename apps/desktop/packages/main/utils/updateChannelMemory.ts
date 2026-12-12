import fs from "node:fs/promises"
import path from "node:path"
import { writeFileAtomically } from "./atomicWrite"
import type { FEReleaseChannel } from "@gd/core_module/bindings"

// In userData, which a data folder move never touches.
export const UPDATE_CHANNEL_NAME = "update_channel.json"

const CHANNELS: readonly FEReleaseChannel[] = ["stable", "beta", "alpha"]

export function isReleaseChannel(value: unknown): value is FEReleaseChannel {
  return CHANNELS.includes(value as FEReleaseChannel)
}

/** The channel a build was published on, read from its version. */
export function buildChannel(version: string): FEReleaseChannel {
  return version.includes("alpha")
    ? "alpha"
    : version.includes("beta")
      ? "beta"
      : "stable"
}

/**
 * Remembers the channel last checked, for the startup error screen, which
 * cannot read the core's database. Never throws.
 */
export async function rememberUpdateChannel(
  userData: string,
  channel: FEReleaseChannel
): Promise<void> {
  try {
    await writeFileAtomically(
      path.join(userData, UPDATE_CHANNEL_NAME),
      JSON.stringify({ version: 1, channel })
    )
  } catch (error) {
    console.warn(`Could not keep the update channel: ${String(error)}`)
  }
}

/** The remembered channel, or null when none was kept or it cannot be read. */
export async function recallUpdateChannel(
  userData: string
): Promise<FEReleaseChannel | null> {
  try {
    const value: unknown = JSON.parse(
      await fs.readFile(path.join(userData, UPDATE_CHANNEL_NAME), "utf8")
    )
    const channel = (value as { version?: unknown; channel?: unknown } | null)
      ?.channel
    return (value as { version?: unknown }).version === 1 &&
      isReleaseChannel(channel)
      ? channel
      : null
  } catch {
    return null
  }
}
