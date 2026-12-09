import { assertRuntimeOperationAvailable } from "./utils/runtimeOperation"
import type { FEReleaseChannel } from "@gd/core_module/bindings"
import { BrowserWindow, ipcMain } from "electron"
import { autoUpdater } from "electron-updater"
import log from "electron-log/main"
import { activeUpdateMetadata } from "./utils/updateProvider"
import type { Installation } from "./utils/updateArtifact"
import { createUpdaterController } from "./utils/updaterController"
import { ownsDownloadedUpdate } from "./utils/downloadedUpdate"
import { createOwnedInstallDispatch } from "./utils/ownedInstallDispatch"
import { appImageInstallBlocker } from "./utils/appImageInstall"
import { installedOnWindows, linuxPackageType } from "./utils/updateCapability"
import {
  passwordDismissed,
  systemPackageInstall
} from "./utils/systemPackageInstall"

async function installationIdentity(): Promise<Installation> {
  let format: Installation["format"] = null
  if (process.platform === "linux") {
    if (process.env.APPIMAGE) format = "appimage"
    else {
      const packageType = await linuxPackageType(process.resourcesPath)
      if (packageType === "unknown")
        return { platform: process.platform, arch: process.arch, format: null }
      // This builder's other supported Linux format is ZIP.
      format = packageType === "none" ? "zip" : packageType
    }
  } else if (process.platform === "darwin") format = "zip"
  else if (
    process.platform === "win32" &&
    !(await installedOnWindows(process.execPath))
  )
    format = "zip"
  return { platform: process.platform, arch: process.arch, format }
}
export default function initAutoUpdater(
  updateFeedOverride?: string | null,
  prepareShutdown?: () => Promise<"stopped" | "forced" | "kept">,
  channelMemory?: {
    rememberChannel(channel: FEReleaseChannel): Promise<void>
    recalledChannel(): Promise<FEReleaseChannel | null>
  },
  /** Restarts GDLauncher once its core has been stopped for an update. */
  restart?: () => void
) {
  log.transports.file.level = "info"
  autoUpdater.logger = log
  if (updateFeedOverride)
    autoUpdater.setFeedURL({ provider: "generic", url: updateFeedOverride })
  autoUpdater.autoDownload = true
  autoUpdater.autoInstallOnAppQuit = true
  autoUpdater.disableDifferentialDownload = true
  autoUpdater.disableWebInstaller = true
  let metadata: ReturnType<typeof activeUpdateMetadata> | undefined
  let packageInstall: ReturnType<typeof systemPackageInstall>
  // A Windows copy unpacked from the ZIP. electron-updater takes it for an
  // installed one and would run the installer for it.
  let portable = false
  const metadataReady = installationIdentity().then((identity) => {
    portable = identity.platform === "win32" && identity.format === "zip"
    metadata = activeUpdateMetadata(autoUpdater, identity, __APP_VERSION__)
    if (identity.format === "deb" || identity.format === "rpm")
      packageInstall = systemPackageInstall(autoUpdater)
  })
  const controller = createUpdaterController({
    version: __APP_VERSION__,
    updater: autoUpdater,
    dispatchInstall: createOwnedInstallDispatch(autoUpdater),
    isDownloaded: (info) => ownsDownloadedUpdate(autoUpdater, info),
    broadcast: (state) =>
      BrowserWindow.getAllWindows().forEach((window) => {
        if (!window.isDestroyed())
          window.webContents.send("gd-update-state-changed", state)
      }),
    artifact: (info) => metadata?.artifact(info) ?? null,
    manual: async () => {
      await metadataReady
      return metadata!.manual()
    },
    latestVersion: async () => {
      await metadataReady
      return metadata!.latest()
    },
    updatesItself: () => !portable,
    installBlocker: () => appImageInstallBlocker(process.env.APPIMAGE),
    installInPlace: () => packageInstall?.install(),
    dismissed: passwordDismissed,
    restart,
    ...channelMemory,
    prepareShutdown: async () => {
      assertRuntimeOperationAvailable()
      if (!prepareShutdown)
        throw new Error("Owned core shutdown is unavailable")
      return prepareShutdown()
    }
  })
  ipcMain.handle(
    "checkForUpdates",
    async (_, channel: FEReleaseChannel, older?: unknown) => {
      await metadataReady
      return controller.check(channel, older === true)
    }
  )
  ipcMain.handle("olderRelease", (_, channel: FEReleaseChannel) =>
    controller.olderRelease(channel)
  )
  ipcMain.handle("checkForUpdatesFromRecovery", async () => {
    await metadataReady
    return controller.checkForRecovery()
  })
  ipcMain.handle("installUpdate", (_, expectedId?: number) =>
    controller.install(expectedId)
  )
  ipcMain.handle("getUpdateState", () => controller.getState())
}
