import type { FEReleaseChannel } from "@gd/core_module/bindings"
import { buildChannel, isReleaseChannel } from "./updateChannelMemory"
import type { UpdateInfo } from "electron-updater"
import { lt, valid } from "semver"
import type {
  CheckForUpdatesResult,
  UpdateErrorCode,
  UpdateStateData
} from "./updateState"
import {
  createOwnedNativePreparation,
  type OwnedNativePreparation
} from "./ownedNativePreparation"

interface InstallAttempt {
  stage: "settling" | "placing" | "shutdown" | "dispatching" | "pending"
  failed: boolean
  /** The user closed the system's password prompt: nothing failed. */
  dismissed?: true
  retire?: () => void
}
interface DownloadOperation {
  info: UpdateInfo
  preparation?: Promise<void>
  native?: OwnedNativePreparation
  /** The ready update's id, when this download repeats that same update. */
  repeats?: number
}

/** Same version and same files. */
function sameUpdate(a: UpdateInfo, b: UpdateInfo) {
  const files = (info: UpdateInfo) =>
    info.files
      .map((file) => `${file.url}\n${file.sha512}`)
      .sort()
      .join("\n")
  return a.version === b.version && files(a) === files(b)
}

/** English reasons an install was refused before anything was stopped. */
const FAILED_CHECK = {
  message: "Failed to check for updates. Please retry.",
  details: "",
  code: "check-failed"
} as const
const BLOCKED_INSTALL: Partial<Record<UpdateErrorCode, string>> = {
  "install-folder-read-only":
    "GDLauncher cannot replace its AppImage because it cannot write to the folder the AppImage is in. Move the AppImage to a folder you own and open it from there, or download the new version from gdlauncher.com."
}

const CHANNEL_RANK: Record<FEReleaseChannel, number> = {
  stable: 0,
  beta: 1,
  alpha: 2
}

/** Unreadable versions are not older. */
function isOlder(version: string, than: string) {
  return !!valid(version) && !!valid(than) && lt(version, than)
}

export function createUpdaterController(io: {
  version: string
  updater: {
    channel: string | null
    allowPrerelease: boolean
    allowDowngrade: boolean
    checkForUpdates(): Promise<unknown>
    quitAndInstall(silent: boolean, run: boolean): void
    on(event: string, callback: (...args: any[]) => void): unknown
  }
  broadcast(state: UpdateStateData): void
  artifact(info: UpdateInfo): string | null
  /**
   * For installs electron-updater cannot update: the newer version and its
   * download (`downloadUrl: null` when the channel has none), or `noUpdate`.
   */
  manual(): Promise<
    (UpdateInfo & { downloadUrl: string | null }) | { noUpdate: true } | null
  >
  /** False when electron-updater must not update this copy: checks only. */
  updatesItself?(): boolean
  /** Why the ready update cannot be installed here, checked before stopping. */
  installBlocker?(): Promise<UpdateErrorCode | null>
  /** Stops the core for the installer. "kept": the user cancelled. */
  prepareShutdown(): Promise<void | "stopped" | "forced" | "kept">
  isDownloaded(info: UpdateInfo): boolean
  dispatchInstall?(): () => void
  /**
   * deb/rpm: the package manager installs the update while GDLauncher runs,
   * after the system's password prompt, so a refusal leaves nothing stopped.
   * Undefined for installs that use `dispatchInstall`.
   */
  installInPlace?(): boolean | undefined
  /** The user closed that password prompt. */
  dismissed?(error: unknown): boolean
  /** Restarts GDLauncher into the version `installInPlace` put on disk. */
  restart?(): void
  /** Keeps the channel of a normal check for checkForRecovery. Never rejects. */
  rememberChannel?(channel: FEReleaseChannel): Promise<void>
  /** The channel last kept, or null. Never rejects. */
  recalledChannel?(): Promise<FEReleaseChannel | null>
  /** The channel's latest version, from its metadata only. */
  latestVersion?(): Promise<string>
}) {
  let locked = false
  let installing: InstallAttempt | null = null
  const checkSettlements = new Set<Promise<void>>()
  const downloadSettlements = new Set<Promise<void>>()
  const downloadOperations = new WeakMap<object, DownloadOperation>()
  const nativePreparation = createOwnedNativePreparation(io.updater)
  let activeDownload: DownloadOperation | null = null
  let downloaded: {
    id: number
    info: UpdateInfo
    operation: DownloadOperation
    /** An install of it failed, so a later download is announced again. */
    spent?: true
  } | null = null
  let revision = 0
  // Ready update the package manager already installed: only a restart is left.
  let placed: number | null = null
  // Nothing restarts the core in this process once an install stopped it.
  let coreStopped = false
  let state: UpdateStateData = {
    revision: 0,
    state: "idle",
    updateInfo: null,
    progress: 0,
    error: null
  }
  function set(update: Partial<UpdateStateData>) {
    state = {
      ...state,
      ...update,
      readyUpdate: downloaded
        ? {
            id: downloaded.id,
            version: downloaded.info.version,
            ...(isOlder(downloaded.info.version, io.version)
              ? { older: true as const }
              : {})
          }
        : null,
      ...(coreStopped ? { restartRequired: true as const } : {}),
      revision: state.revision + 1
    }
    io.broadcast(state)
  }
  const nativeInstallPending = () =>
    installing?.stage === "dispatching" || installing?.stage === "pending"
  /** A failed repeat may have replaced the cached file, so drop the update. */
  function dropLostRepeat(operation: DownloadOperation | null) {
    if (
      !downloaded ||
      operation?.repeats !== downloaded.id ||
      io.isDownloaded(downloaded.info)
    )
      return
    downloaded.operation.native?.dispose()
    downloaded = null
  }
  function failPreparation(operation: DownloadOperation, error: unknown) {
    if (downloaded?.operation !== operation && activeDownload !== operation)
      return
    nativePreparation.rememberError(error)
    operation.native?.dispose()
    if (downloaded?.operation === operation) downloaded = null
    if (activeDownload === operation) activeDownload = null
    dropLostRepeat(operation)
    revision++
    locked = false
    const attempt = installing
    if (attempt) {
      attempt.failed = true
      if (attempt.stage === "pending") releaseFailedDispatch(attempt)
    }
    set({
      state: "error",
      updateInfo: null,
      progress: 0,
      error: {
        message: "Update preparation failed. Check for updates and retry.",
        details: "",
        code: "prepare-failed"
      }
    })
  }
  function retainDownloadSettlement(result: unknown) {
    const value = result as {
      updateInfo?: UpdateInfo
      versionInfo?: UpdateInfo
      downloadPromise?: Promise<unknown>
    } | null
    const work = value?.downloadPromise
    if (!work || typeof work.then !== "function") return
    // AppUpdater returns the object emitted by update-available, so look the
    // operation up by identity rather than by version.
    const info = value?.updateInfo ?? value?.versionInfo
    const operation = info && downloadOperations.get(info)
    // The check settles before its automatic download (and on macOS before
    // native serving ends), so this only fences late error callbacks.
    const settlement = Promise.resolve(work).then(
      () => {},
      (error) => {
        if (!operation) return
        // macOS native preparation can reject after the helper metadata
        // arrived: fail the operation so a retry starts fresh.
        failPreparation(operation, error)
      }
    )
    if (operation) operation.preparation = settlement
    downloadSettlements.add(settlement)
    void settlement.then(() => {
      downloadSettlements.delete(settlement)
      if (operation?.preparation === settlement)
        operation.preparation = undefined
    })
  }
  function releaseFailedDispatch(attempt: InstallAttempt) {
    attempt.retire?.()
    void Promise.all([...downloadSettlements]).then(() => {
      if (installing === attempt && attempt.failed) installing = null
    })
  }
  function unavailable(
    code: UpdateErrorCode,
    message: string,
    updateInfo: UpdateStateData["updateInfo"] = null
  ) {
    locked = false
    set({
      state: "unsupported",
      updateInfo,
      progress: 0,
      error: { message, details: "", code }
    })
  }
  io.updater.on("update-available", (info: UpdateInfo) => {
    if (nativeInstallPending()) return
    // A later check downloads the ready update again from its cache. It keeps
    // its id meanwhile, so the window neither loses nor re-announces it.
    const repeats =
      downloaded && !downloaded.spent && sameUpdate(downloaded.info, info)
        ? downloaded.id
        : undefined
    if (repeats === undefined) {
      downloaded?.operation.native?.dispose()
      downloaded = null
    }
    activeDownload?.native?.dispose()
    activeDownload = {
      info: { ...info, files: info.files.map((file) => ({ ...file })) },
      repeats
    }
    downloadOperations.set(info, activeDownload)
    locked = true
    // The automatic download still holds the lock. Reading the URL never
    // starts another check.
    let downloadUrl: string | null = null
    try {
      downloadUrl = io.artifact(info)
    } catch {
      /* The native auto-download works without it. */
    }
    set({
      state: "downloading",
      progress: 0,
      error: null,
      updateInfo: { ...info, downloadUrl }
    })
  })
  io.updater.on("update-not-available", () => {
    if (nativeInstallPending()) return
    locked = false
    set({ state: "no-update", updateInfo: null, progress: 0, error: null })
  })
  io.updater.on("download-progress", (progress: { percent: number }) => {
    if (!nativeInstallPending()) set({ progress: progress.percent })
  })
  io.updater.on("update-downloaded", () => {
    if (nativeInstallPending()) return
    locked = false
    if (!activeDownload || !io.isDownloaded(activeDownload.info)) {
      downloaded?.operation.native?.dispose()
      downloaded = null
      set({
        state: "error",
        error: {
          message:
            "The downloaded update is unavailable. Check for updates and retry.",
          details: "",
          code: "download-unavailable"
        }
      })
      return
    }
    const operation = activeDownload
    // A repeat keeps the ready update's id; anything else gets a new one.
    const ready =
      downloaded && downloaded.id === operation.repeats ? downloaded : null
    downloaded?.operation.native?.dispose()
    operation.native = nativePreparation.watch((error) =>
      failPreparation(operation, error)
    )
    if (ready) {
      ready.info = operation.info
      ready.operation = operation
    } else
      downloaded = { id: state.revision + 1, info: operation.info, operation }
    activeDownload = null
    set({ state: "downloaded", progress: 100 })
  })
  io.updater.on("error", (error: unknown) => {
    if (nativePreparation.ownsError(error)) return
    const attempt = installing
    if (attempt?.stage === "placing" && io.dismissed?.(error)) {
      attempt.dismissed = true
      return
    }
    if (attempt) {
      attempt.failed = true
      if (downloaded) downloaded.spent = true
    }
    revision++
    locked = false
    const failed = activeDownload
    activeDownload = null
    dropLostRepeat(failed)
    set({
      state: "error",
      updateInfo: null,
      progress: 0,
      error:
        attempt || failed
          ? {
              message: "Update failed. Check your connection and retry.",
              details: "",
              code: "update-failed"
            }
          : FAILED_CHECK
    })
    // A failed dispatch is released only after native download callbacks end.
    if (attempt?.stage === "pending") releaseFailedDispatch(attempt)
  })
  const busy = () =>
    !!(
      locked ||
      installing ||
      downloaded?.operation.preparation ||
      activeDownload?.preparation ||
      downloaded?.operation.native?.pending() ||
      activeDownload?.native?.pending()
    )
  /** Older releases can only come from a channel below this build's. */
  const below = (channel: FEReleaseChannel) =>
    CHANNEL_RANK[channel] < CHANNEL_RANK[buildChannel(io.version)]
  /** Sets the channel. Older releases are allowed last, and only if asked. */
  function point(channel: FEReleaseChannel, older: boolean) {
    io.updater.channel = channel === "stable" ? "latest" : channel
    io.updater.allowPrerelease = channel !== "stable"
    io.updater.allowDowngrade = older && below(channel)
  }
  async function check(
    channel: FEReleaseChannel,
    older: boolean
  ): Promise<CheckForUpdatesResult> {
    {
      if (busy()) return { status: "busy", currentState: state }
      if (io.version.includes("snapshot"))
        return { status: "snapshot-version", currentState: state }
      locked = true
      let settled!: () => void
      const settlement = new Promise<void>((resolve) => {
        settled = resolve
      })
      checkSettlements.add(settlement)
      try {
        const ownedRevision = ++revision
        set({ state: "checking", updateInfo: null, error: null, progress: 0 })
        point(channel, older)
        try {
          const result =
            io.updatesItself?.() === false
              ? null
              : await io.updater.checkForUpdates()
          retainDownloadSettlement(result)
          if (ownedRevision !== revision)
            return { status: "checking", currentState: state }
          if (result === null) {
            try {
              const metadata = await io.manual()
              if (ownedRevision !== revision)
                return { status: "checking", currentState: state }
              locked = false
              if (metadata && "noUpdate" in metadata)
                set({
                  state: "no-update",
                  updateInfo: null,
                  progress: 0,
                  error: null
                })
              else if (metadata?.downloadUrl)
                set({
                  state: "manual-update",
                  updateInfo: metadata,
                  progress: 0,
                  error: null
                })
              else
                unavailable(
                  "no-manual-download",
                  "Automatic updates are unavailable for this installation. No matching manual artifact is available; check the official downloads or retry later.",
                  metadata
                )
            } catch {
              if (ownedRevision !== revision)
                return { status: "checking", currentState: state }
              unavailable(
                "manual-check-failed",
                "Automatic updates are unavailable. Manual update metadata could not be checked; check the official downloads or retry."
              )
            }
          }
        } catch {
          if (ownedRevision !== revision)
            return { status: "checking", currentState: state }
          locked = false
          set({
            state: "error",
            updateInfo: null,
            progress: 0,
            error: FAILED_CHECK
          })
        }
        return {
          status: ([
            "unsupported",
            "manual-update",
            "no-update",
            "error"
          ].includes(state.state)
            ? state.state
            : "checking") as CheckForUpdatesResult["status"],
          currentState: state
        }
      } finally {
        checkSettlements.delete(settlement)
        settled()
      }
    }
  }
  return {
    getState: () => state,
    /** `older`: the user agreed to go back to the release `olderRelease` named. */
    check(
      channel: FEReleaseChannel,
      older = false
    ): Promise<CheckForUpdatesResult> {
      // Not awaited: the check must start in the caller's turn.
      if (isReleaseChannel(channel)) void io.rememberChannel?.(channel)
      return check(channel, older)
    },
    /**
     * The older version a check on `channel` would install, to ask first.
     * Null when there is nothing to ask or it cannot be read. Never rejects.
     */
    async olderRelease(channel: FEReleaseChannel): Promise<string | null> {
      if (
        !io.latestVersion ||
        !isReleaseChannel(channel) ||
        !below(channel) ||
        io.version.includes("snapshot") ||
        busy()
      )
        return null
      // Locked like a check, so another check cannot change the channel.
      locked = true
      try {
        point(channel, false)
        const version = await io.latestVersion()
        return isOlder(version, io.version) ? version : null
      } catch {
        return null
      } finally {
        locked = false
      }
    },
    /**
     * Check for the startup error screen, which cannot read settings: uses the
     * last checked channel, else the build's. Never installs an older release.
     */
    async checkForRecovery(): Promise<CheckForUpdatesResult> {
      return check(
        (await io.recalledChannel?.()) ?? buildChannel(io.version),
        false
      )
    },
    async install(expectedId?: number): Promise<"kept" | undefined> {
      const captured = downloaded
      if (!captured || (expectedId !== undefined && expectedId !== captured.id))
        throw new Error("No automatic update is ready to install")
      if (installing)
        throw new Error("Update installation is already in progress")
      const admitted = () =>
        downloaded === captured && io.isDownloaded(captured.info)
      const refuse = (code: UpdateErrorCode, message: string): never => {
        if (downloaded === captured) {
          captured.operation.native?.dispose()
          downloaded = null
          set({ state: "error", error: { message, details: "", code } })
        }
        throw new Error(message)
      }
      if (!admitted())
        refuse(
          "download-unavailable",
          "The downloaded update is unavailable. Check for updates and retry."
        )
      const attempt: InstallAttempt = { stage: "settling", failed: false }
      installing = attempt
      try {
        // Checks started before the click may still replace the update.
        if (checkSettlements.size) await Promise.all([...checkSettlements])
        // Squirrel.Mac may still be fetching the update. Wait while the core
        // runs, so a failure cannot leave GDLauncher without its core.
        const native = captured.operation.native
        if (native?.pending()) await native.settled
        const blocker = io.installBlocker ? await io.installBlocker() : null
        if (!admitted())
          refuse(
            "update-changed",
            "The selected update changed while checking. Check for updates and retry."
          )
        if (attempt.failed)
          throw new Error("Update failed before installation. Please retry.")
        if (blocker) {
          // Nothing was stopped and the update stays ready.
          const message =
            BLOCKED_INSTALL[blocker] ?? "The update cannot be installed here."
          set({
            state: "error",
            error: { message, details: "", code: blocker }
          })
          throw new Error(message)
        }
        if (io.restart && io.installInPlace && placed !== captured.id) {
          attempt.stage = "placing"
          const installed = io.installInPlace()
          if (installed === false) {
            if (attempt.dismissed) {
              if (installing === attempt) installing = null
              return "kept"
            }
            throw new Error("The update could not be installed.")
          }
          if (installed) placed = captured.id
        }
        const restartOnly = placed === captured.id
        attempt.stage = "shutdown"
        if ((await io.prepareShutdown()) === "kept") {
          // The download is untouched, so it can be installed later.
          if (installing === attempt) installing = null
          return "kept"
        }
        coreStopped = true
        // An installed package only needs the restart: it is on disk already.
        if (!restartOnly) {
          if (!admitted())
            refuse(
              "update-changed",
              "The selected update changed during shutdown. Check for updates and retry."
            )
          if (attempt.failed)
            throw new Error("Update failed during shutdown. Please retry.")
        }
        attempt.stage = "dispatching"
        if (restartOnly) io.restart!()
        else if (io.dispatchInstall) attempt.retire = io.dispatchInstall()
        else io.updater.quitAndInstall(true, true)
        attempt.stage = "pending"
        // A void return is neither success nor failure: hold the attempt until
        // an error or exit.
        if (attempt.failed) releaseFailedDispatch(attempt)
      } catch (error) {
        captured.spent = true
        if (attempt.stage === "dispatching" || attempt.stage === "pending") {
          attempt.failed = true
          releaseFailedDispatch(attempt)
        } else if (installing === attempt) installing = null
        // The core is stopped, so the player must be told to restart.
        if (coreStopped && !state.restartRequired)
          set({
            state: "error",
            progress: 0,
            error:
              state.state === "error" && state.error
                ? state.error
                : {
                    message:
                      "The update could not be installed. Restart GDLauncher to keep using it.",
                    details: "",
                    code: "update-failed"
                  }
          })
        throw error
      }
    }
  }
}
