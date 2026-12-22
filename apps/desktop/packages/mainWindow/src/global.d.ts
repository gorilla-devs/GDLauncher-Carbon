import type {
  RuntimeMoveNotice,
  RuntimePathChange,
  RuntimePathValidation,
  RuntimeRelocationResult
} from "../../main/utils/runtimeRelocation"
import type { ShutdownPromptMessage } from "../../main/utils/shutdownPrompt"
import type { DbRecoveryCategory } from "../../main/utils/dbRecovery"
import type { DatabaseBackup } from "../../main/utils/coreOutput"
import type { FEReleaseChannel } from "@gd/core_module/bindings"
import { BoundsSize } from "./utils/adhelper"
import type { Log } from "../../main/coreModule"

import type {
  UpdateStateData,
  CheckForUpdatesResult
} from "../../main/utils/updateState"

declare global {
  interface Window {
    fatalError: (
      error: string | Log[],
      moduleName?: string,
      backup?: DatabaseBackup,
      dbRecovery?: DbRecoveryCategory
    ) => void
    backwardsMigrationError: (logs?: Log[]) => void
    ipcRenderer: import("electron").IpcRenderer
    report: any
    getAdSize: () => Promise<{
      adSize: BoundsSize
      bannerAdSize?: BoundsSize
      hideAdText?: boolean
    }>
    openFileDialog: (
      filters: Electron.OpenDialogOptions
    ) => Promise<Electron.OpenDialogReturnValue>
    showSaveDialog: (
      filters: Electron.SaveDialogOptions
    ) => Promise<Electron.SaveDialogReturnValue>
    adSizeChanged: (
      cb: (event: Electron.IpcRendererEvent, ...args: any[]) => void
    ) => void
    /** `older`: the user agreed to go back to the release `olderRelease` named. */
    checkForUpdates: (
      releaseChannel: FEReleaseChannel,
      older?: boolean
    ) => Promise<CheckForUpdatesResult | null>
    /** The older release a check on this channel would go back to, or null. */
    olderRelease?: (releaseChannel: FEReleaseChannel) => Promise<string | null>
    getUpdateState: () => Promise<UpdateStateData | null>
    onUpdateStateChanged: (
      cb: (event: Electron.IpcRendererEvent, state: UpdateStateData) => void
    ) => void
    /** Resolves "kept" when the user chose to keep GDLauncher open. */
    installUpdate: (expectedId?: number) => Promise<"kept" | undefined>
    openExternalLink: (link: string) => void
    openFolder: (path: string) => void
    copyToClipboard: (text: string) => void
    openAdPrivacySettings: () => Promise<boolean>
    shouldShowAdPrivacyNotice: () => Promise<boolean>
    isAdPrivacySettingsAvailable: () => Promise<boolean>
    getCoreModule: () => Promise<
      | {
          type: "success"
          port: string
          apiToken: string
          logs: Log[]
        }
      | {
          type: "error"
          logs: Log[]
          backup?: DatabaseBackup
          dbRecovery?: DbRecoveryCategory
        }
      | {
          type: "backwardsMigration"
          logs: Log[]
        }
    >
    getCurrentOS: () => Promise<{
      platform: string
      arch: string
      supportsAutoUpdate: boolean
      /** deb or rpm: installing the update asks for an administrator password. */
      updateAsksForPassword: boolean
      /** A Windows copy unpacked from the ZIP, which nothing updates. */
      portable: boolean
    }>
    getInitialRuntimePath: () => Promise<string>
    getRuntimePath: () => Promise<string>
    changeRuntimePath: (
      newPath: string | null,
      switchOnly?: boolean,
      // Also move what is in the old folder and is not the launcher's.
      moveUnfamiliar?: boolean,
      // Move even if the new folder's drive reports too little space.
      ignoreSpace?: boolean
    ) => Promise<RuntimeRelocationResult>
    // What a switch to this folder would open, and what a move would leave.
    describeRuntimePathChange: (newPath: string) => Promise<RuntimePathChange>
    // What a move left in the old folder; shown on every start until dismissed.
    takeRuntimeMoveNotice: () => Promise<RuntimeMoveNotice | null>
    dismissRuntimeMoveNotice: () => Promise<void>
    // The data folder this start could not open, and the default used instead.
    getUnavailableRuntimePath: () => Promise<{
      folder: string
      current: string
    } | null>
    // Keeps the default folder for later starts.
    keepDefaultRuntimePath: () => Promise<void>
    changeRuntimePathProgress: (
      cb: (event: Electron.IpcRendererEvent, ...args: any[]) => void
    ) => void
    validateRuntimePath: (
      newPath: string | null
    ) => Promise<RuntimePathValidation>
    skipIntroAnimation: boolean
    closeWindow: () => void
    onShowWindowCloseModal: (
      cb: (reasons: {
        game: boolean
        servers: boolean
        installs: boolean
      }) => void
    ) => () => void
    /** What a restart or update install would stop. Nothing when the close warning is off. */
    shutdownStops: () => Promise<{ servers: boolean; installs: boolean }>
    /** Resolves "kept" when the user chose to keep GDLauncher open. */
    relaunch: () => Promise<{ status: "kept" | "relaunching" } | undefined>
    /**
     * The background service stopped; nothing works until a restart.
     * `coreExit` covers a page loaded afterwards.
     */
    onCoreExited: (
      cb: (exit: { code: number | null; signal: string | null }) => void
    ) => () => void
    coreExit: () => Promise<{
      code: number | null
      signal: string | null
    } | null>
    onShutdownPrompt: (
      cb: (message: ShutdownPromptMessage) => void
    ) => () => void
    answerShutdownPrompt: (
      id: number,
      choice: "wait" | "force" | "keep"
    ) => void
    /** Prompt `id` is on screen; without this main asks natively. */
    shownShutdownPrompt: (id: number) => void
    setShutdownPromptText: (text: Record<string, string>) => void
    listenToCoreModuleProgress: (
      cb: (event: Electron.IpcRendererEvent, progress: number) => void
    ) => void
    getCurrentProgress: () => Promise<number | null>
    listenToCoreModuleStep: (
      cb: (
        event: Electron.IpcRendererEvent,
        step: { step: string; since: number }
      ) => void
    ) => void
    getCoreModuleStep: () => Promise<{ step: string; since: number } | null>
    onProtocolUrl: (cb: (url: string) => void) => () => void
    adView: {
      setLabels: (whyAds: string) => void
      setRemoveAds: (label: string | null) => void
      onOpenWhyAds: (cb: () => void) => () => void
      onOpenRemoveAds: (cb: () => void) => () => void
    }
    themeHost: {
      /** A dropped file's path on disk, or "" when it has none. */
      pathForFile: (file: File) => string
      /** False in e2e builds: themes keep moving without a GPU there. */
      checksGpu: () => Promise<boolean>
      onResetTheme: (cb: () => void) => () => void
      onWindowVisibility: (cb: (visible: boolean) => void) => () => void
      setMenuLabels: (labels: { view: string; resetTheme: string }) => void
    }
  }
}

export {}
