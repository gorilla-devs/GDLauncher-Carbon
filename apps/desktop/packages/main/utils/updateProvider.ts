import type { AppUpdater, UpdateInfo } from "electron-updater"
import { createClient } from "electron-updater/out/providerFactory"
import type { Provider } from "electron-updater/out/providers/Provider"
import { gt } from "semver"
import { selectUpdateArtifact, type Installation } from "./updateArtifact"

/**
 * electron-updater 6.8.3 internals, not public API: doCheckForUpdates sets
 * info/provider before update-available, and resolveFiles has no side
 * effects. Manual checks use the same active client (override wins).
 */
interface PinnedUpdater {
  clientPromise: Promise<Provider<UpdateInfo>> | null
  updateInfoAndProvider: {
    info: UpdateInfo
    provider: Provider<UpdateInfo>
  } | null
  configOnDisk: { value: Promise<Parameters<typeof createClient>[0]> }
  createProviderRuntimeOptions(): Parameters<typeof createClient>[2]
}
export function activeUpdateMetadata(
  updater: AppUpdater,
  installation: Installation,
  currentVersion: string
) {
  const pinned = updater as unknown as PinnedUpdater
  const client = () => {
    if (!pinned.clientPromise)
      pinned.clientPromise = pinned.configOnDisk.value.then((config) =>
        createClient(config, updater, pinned.createProviderRuntimeOptions())
      )
    return pinned.clientPromise
  }
  return {
    artifact(info: UpdateInfo) {
      const active = pinned.updateInfoAndProvider
      if (active?.info !== info) return null
      return selectUpdateArtifact(
        active.provider.resolveFiles(info),
        installation
      )
    },
    /** The channel's latest version, from its metadata file only. */
    async latest(): Promise<string> {
      return (await (await client()).getLatestVersion()).version
    },
    /**
     * Compared with this build first, so an up-to-date install has no update
     * even when the channel has nothing for its format. A newer version
     * without a matching download has `downloadUrl: null`.
     */
    async manual(): Promise<
      { noUpdate: true } | (UpdateInfo & { downloadUrl: string | null })
    > {
      const provider = await client()
      const info = await provider.getLatestVersion()
      if (
        info.version === currentVersion ||
        (!updater.allowDowngrade && !gt(info.version, currentVersion))
      )
        return { noUpdate: true }
      return {
        ...info,
        downloadUrl: selectUpdateArtifact(
          provider.resolveFiles(info),
          installation
        )
      }
    }
  }
}
