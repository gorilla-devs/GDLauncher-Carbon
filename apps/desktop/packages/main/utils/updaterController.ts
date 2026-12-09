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
  /** The ready update's id, when this download is that same update again. */
  repeats?: number
}

/** Whether two checks found one and the same update: its version and files. */
function sameUpdate(a: UpdateInfo, b: UpdateInfo) {
  const files = (info: UpdateInfo) =>
    info.files
      .map((file) => `${file.url}\n${file.sha512}`)
      .sort()
      .join("\n")
  return a.version === b.version && files(a) === files(b)
}

/** English reasons, for logs and the untranslated loading screen, why an
 *  install was refused before anything was stopped. */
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

/** Whether `version` is an older release than `than`. Unreadable is not older. */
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
  /** Metadata for an installation electron-updater cannot update: no update
   *  when it is current, otherwise the newer version with its matching
   *  download, or `downloadUrl: null` when the channel has none for it. */
  manual(): Promise<
    (UpdateInfo & { downloadUrl: string | null }) | { noUpdate: true } | null
  >
  /** False for a copy electron-updater would update and must not: a check
   *  then reads the channel's metadata alone, like one the updater declines,
   *  and nothing is downloaded. */
  updatesItself?(): boolean
  /** Why the ready update cannot be installed here, found before the core is
   *  stopped for it, or null when nothing stands in the way. */
  installBlocker?(): Promise<UpdateErrorCode | null>
  /**
   * Stops the core so the installer can run. Resolves "kept" when the user
   * chose to keep GDLauncher open instead: nothing is installed and the
   * update stays ready.
   */
  prepareShutdown(): Promise<void | "stopped" | "forced" | "kept">
  isDownloaded(info: UpdateInfo): boolean
  dispatchInstall?(): () => void
  /**
   * A deb or rpm install: has the system's package manager install the ready
   * update now, while GDLauncher still runs, and resolves whether it went in.
   * The system asks for an administrator password first, so this comes before
   * anything is stopped: a refused password leaves GDLauncher as it was. A
   * failure is the updater's error by the time this returns false. Undefined
   * for an installation updated the usual way, by `dispatchInstall`.
   */
  installInPlace?(): boolean | undefined
  /** Whether an updater error is the user closing that password prompt. */
  dismissed?(error: unknown): boolean
  /** Restarts GDLauncher into the version `installInPlace` put on disk. */
  restart?(): void
  /** Keeps the channel of a normal check for checkForRecovery. Never rejects. */
  rememberChannel?(channel: FEReleaseChannel): Promise<void>
  /** The channel last kept, or null. Never rejects. */
  recalledChannel?(): Promise<FEReleaseChannel | null>
  /** The latest version on the channel the updater is set to, read from the
   *  channel's metadata alone: nothing is checked for or downloaded. */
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
    /** An install of it failed. A later download of it is announced anew. */
    spent?: true
  } | null = null
  let revision = 0
  // The ready update the package manager has already installed. GDLauncher
  // was kept open after it, so only the restart is left.
  let placed: number | null = null
  // Set once an install stopped the core. Nothing starts it again in this
  // process, so every later state says a restart is needed.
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
  /**
   * A repeat that fails may have replaced the cached file it started from.
   * The ready update goes with it then, instead of offering an install that
   * can only be refused.
   */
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
    // AppUpdater returns the exact object emitted by update-available. Capture
    // that operation, rather than infer ownership from an equal version/hash.
    const info = value?.updateInfo ?? value?.versionInfo
    const operation = info && downloadOperations.get(info)
    // The check settles before its automatic download. Mac's outer downloaded
    // event also precedes native serving completion, so this is not an install
    // admission gate. After failure it fences the known late error callbacks.
    const settlement = Promise.resolve(work).then(
      () => {},
      (error) => {
        if (!operation) return
        // Helper metadata precedes Mac native preparation and survives its
        // rejection. Retire that failed authority so recovery starts fresh work.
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
    // A later check finds the update that is already downloaded and downloads
    // it again, from its cached file. It stays ready under its id meanwhile,
    // so the window neither loses it nor announces it a second time.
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
    // Automatic download still owns the lock. URL resolution reads the exact
    // active provider metadata and never starts another check.
    let downloadUrl: string | null = null
    try {
      downloadUrl = io.artifact(info)
    } catch {
      /* Native auto-download remains independently supported. */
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
    // A repeat hands its download to the update that is already ready, which
    // keeps its id and stays the one an install in progress was started for.
    // Anything else is a new update with a new id.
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
      // With nothing downloading or installing, it was the check that failed.
      error:
        attempt || failed
          ? {
              message: "Update failed. Check your connection and retry.",
              details: "",
              code: "update-failed"
            }
          : FAILED_CHECK
    })
    // Keep synchronous failure ownership until quitAndInstall returns. A later
    // error releases admission only after known native download callbacks end.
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
  /** A channel below the one this build was published on: the only place an
   *  older release can come from. */
  const below = (channel: FEReleaseChannel) =>
    CHANNEL_RANK[channel] < CHANNEL_RANK[buildChannel(io.version)]
  /** Sets the updater to a channel. Setting its channel alone would also
   *  allow older releases, so that is always said last. */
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
    /**
     * A check never takes an older release by itself. `older` says the user
     * agreed to go back to the one `olderRelease` named on a lower channel.
     */
    check(
      channel: FEReleaseChannel,
      older = false
    ): Promise<CheckForUpdatesResult> {
      // Not awaited: the check must be admitted in the caller's own turn.
      if (isReleaseChannel(channel)) void io.rememberChannel?.(channel)
      return check(channel, older)
    },
    /**
     * The version a check on `channel` would take this build back to, for the
     * question asked before it does. Null when there is nothing to ask: the
     * channel is not below this build's, its latest release is not older, or
     * it cannot be read just now. Never rejects.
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
      // Held like a check: one that started now would set the updater to its
      // own channel while this one is still being read.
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
     * The check of the screen shown when the core cannot start, which cannot read the
     * release channel setting: the channel last checked, else the build's own. It
     * never installs an older release, since the user is not there to have chosen one.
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
        // Checks admitted before the click may still publish a replacement.
        // Reconcile all of them before shutdown; newly requested checks are busy.
        if (checkSettlements.size) await Promise.all([...checkSettlements])
        // Squirrel.Mac may still be fetching the update. If that failed after
        // the core was stopped, GDLauncher would be left without its core, so
        // wait for it while the core still runs.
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
          // Nothing was stopped and the update stays ready: once the cause is
          // fixed, Install works again.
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
          // The core is back to normal and the download is untouched, so
          // the same update can be installed later.
          if (installing === attempt) installing = null
          return "kept"
        }
        coreStopped = true
        // A package that is installed is restarted into whatever happened
        // meanwhile: the version on disk is the new one already.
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
        // A void return is neither completion nor failure. Retain this owner
        // until a real error permits recovery or the application exits.
        if (attempt.failed) releaseFailedDispatch(attempt)
      } catch (error) {
        captured.spent = true
        if (attempt.stage === "dispatching" || attempt.stage === "pending") {
          attempt.failed = true
          releaseFailedDispatch(attempt)
        } else if (installing === attempt) installing = null
        // A failure reported before the core finished stopping, or none at
        // all, still has to tell the player that only a restart helps now.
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
