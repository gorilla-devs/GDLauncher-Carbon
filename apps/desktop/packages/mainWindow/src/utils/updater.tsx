import { FEReleaseChannel } from "@gd/core_module/bindings"
import { createEffect, createMemo, createSignal, onCleanup } from "solid-js"
import { rspc } from "./rspcClient"
import { toast, Progress } from "@gd/ui"
import { i18n } from "@gd/i18n"
import { confirmShutdownStops } from "./shutdownQuestion"
import { askOlderRelease } from "./olderReleaseQuestion"
import type {
  UpdateErrorCode,
  UpdateStateData
} from "../../../main/utils/updateState"

/**
 * The place of one update notice. For a moment after the toast library closes
 * a notice, on a pressed button or on `dismiss`, it also removes whatever is
 * shown under that notice's id: the checking notice that follows Retry, the
 * failure that follows a download. So a place whose notice was closed moves
 * on to a new id, and what is shown there next stays.
 */
function noticePlace(base: string) {
  let closed = 0
  const id = () => (closed ? `${base}-${closed}` : base)
  return {
    id,
    close() {
      toast.dismiss(id())
      closed++
    },
    /** `press` is the click the toast library hands to a button's action. */
    pressed(press?: unknown) {
      if (press) closed++
    }
  }
}
const checkNotice = noticePlace("updater-checking")
const updateNotice = noticePlace("updater-downloading")
const manualNotice = noticePlace("updater-manual-update")

export const [supportsAutoUpdate, setSupportsAutoUpdate] = createSignal(false)
// A deb or rpm install: the system asks for an administrator password when
// the update is installed, at once after Install Now or when GDLauncher quits.
const [updateAsksForPassword, setUpdateAsksForPassword] = createSignal(false)
export const [isManualCheck, setIsManualCheck] = createSignal(false)
export const [isCheckingForUpdates, setIsCheckingForUpdates] =
  createSignal(false)
export const [downloadProgress, setDownloadProgress] = createSignal(0)
export const [hasPendingUpdate, setHasPendingUpdate] = createSignal(false)
export const [pendingUpdateVersion, setPendingUpdateVersion] = createSignal<
  string | null
>(null)

// The ready update is an older release than this build.
const [pendingUpdateOlder, setPendingUpdateOlder] = createSignal(false)

// Store downloading version in a signal for reactive access
const [downloadingVersion, setDownloadingVersion] = createSignal("...")

// Language signal for reactive translations - updates when i18next language changes
const [currentLanguage, setCurrentLanguage] = createSignal(
  i18n.language || "english"
)

// Subscribe to i18next language changes (runs once at module load)
i18n.on("languageChanged", (lang: string) => {
  setCurrentLanguage(lang)
})

// Reactive translation function - accesses language signal to trigger re-renders
function t(key: string, options?: Record<string, unknown>) {
  currentLanguage() // Access signal to create reactive dependency
  return i18n.t(key, options ?? {})
}

// Reactive toast components that update when language changes
function UpdateReadyTitle() {
  return (
    <>
      {t(
        pendingUpdateOlder()
          ? "app:_trn_update_older_ready"
          : "app:_trn_update_ready",
        { version: pendingUpdateVersion() || "..." }
      )}
    </>
  )
}

function UpdateReadyDescription() {
  return (
    <>
      {t(
        updateAsksForPassword()
          ? "app:_trn_update_ready_description_password"
          : "app:_trn_update_ready_description"
      )}
    </>
  )
}

function UpdateInstallingTitle() {
  return <>{t("app:_trn_update_installing")}</>
}

function UpdateInstallingDescription() {
  return <>{t("app:_trn_update_installing_description")}</>
}

function InstallButtonLabel() {
  return <>{t("app:_trn_update_install_button")}</>
}

function LaterButtonLabel() {
  return <>{t("app:_trn_update_later_button")}</>
}

function DownloadingTitle() {
  return (
    <>{t("app:_trn_update_downloading", { version: downloadingVersion() })}</>
  )
}

// The notice names the version its Copy Link downloads, also while a later
// check runs.
function ManualUpdateTitle(props: { version: string }) {
  return <>{t("app:_trn_update_version", { version: props.version })}</>
}

function ManualUpdateDescription() {
  return <>{t("app:_trn_update_manual_required")}</>
}

function CopyLinkButtonLabel() {
  return <>{t("app:_trn_update_copy_link")}</>
}

function CheckingTitle() {
  return <>{t("app:_trn_update_checking")}</>
}

function CheckingDescription() {
  return <>{t("app:_trn_update_checking_description")}</>
}

// Main describes each failure in English for its logs and tags it with a code;
// players read the translated text for that code.
const UPDATE_ERROR_TEXT: Record<UpdateErrorCode, string> = {
  "prepare-failed": "app:_trn_update_prepare_failed_description",
  "download-unavailable": "app:_trn_update_download_unavailable_description",
  "update-changed": "app:_trn_update_changed_description",
  "update-failed": "app:_trn_update_connection_failed_description",
  "check-failed": "app:_trn_update_check_error_description",
  "no-manual-download": "app:_trn_update_unavailable_no_download_description",
  "manual-check-failed": "app:_trn_update_unavailable_check_failed_description",
  "install-folder-read-only":
    "app:_trn_update_install_folder_read_only_description"
}
const updateErrorText = (
  error: UpdateStateData["error"] | undefined,
  fallbackKey: string
) => t((error?.code && UPDATE_ERROR_TEXT[error.code]) || fallbackKey)

let pendingReady: { id: number; version: string; older?: true } | undefined
let lastReleaseChannel: FEReleaseChannel = "stable"
let installingReady: number | undefined
let lastUpdatePhase = "idle"
interface InstallPresentation {
  id: number
  retry: () => Promise<void>
  /** A failure toast already explains this attempt. */
  reported?: boolean
}
let installingPresentation: InstallPresentation | undefined
/** Shows the failure of an install or of a ready update. False when it is not
 *  this one's to show: a newer update or another attempt has the notice. */
function installationFailure(message: string, captured: InstallPresentation) {
  if (
    (pendingReady && pendingReady.id !== captured.id) ||
    ["downloading", "manual-update"].includes(lastUpdatePhase)
  )
    return false
  if (installingPresentation && installingPresentation !== captured)
    return false
  if (installingPresentation === captured) installingPresentation = undefined
  captured.reported = true
  toast.error(t("app:_trn_update_failed"), {
    id: updateNotice.id(),
    description: message,
    duration: 8000,
    closeButton: true,
    cancel: undefined,
    action:
      pendingReady?.id === captured.id
        ? { label: <InstallButtonLabel />, onClick: captured.retry }
        : {
            label: i18n.t("general:_trn_retry"),
            onClick: (press?: unknown) => {
              updateNotice.pressed(press)
              return manualCheckForUpdates(lastReleaseChannel)
            }
          }
  })
  return true
}
export function showPendingUpdateToast() {
  // With the core stopped no update can be installed: the restart is the way.
  if (restartNeeded) {
    showRestartRequired()
    return
  }
  const captured = pendingReady
  if (!captured || installingPresentation?.id === captured.id) return
  const install = async (press?: unknown) => {
    updateNotice.pressed(press)
    if (pendingReady?.id !== captured.id || installingReady !== undefined)
      return
    installingReady = captured.id
    // Installing restarts GDLauncher, which stops local servers and cancels
    // installs, so it asks first. The notice comes back if the answer is no.
    if (!(await confirmShutdownStops("update"))) {
      if (installingReady === captured.id) installingReady = undefined
      showPendingUpdateToast()
      return
    }
    if (pendingReady?.id !== captured.id) {
      if (installingReady === captured.id) installingReady = undefined
      return
    }
    const presentation: InstallPresentation = {
      id: captured.id,
      retry: install
    }
    installingPresentation = presentation
    toast.loading(<UpdateInstallingTitle />, {
      id: updateNotice.id(),
      description: <UpdateInstallingDescription />,
      duration: Infinity,
      closeButton: false,
      action: undefined,
      cancel: undefined
    })
    let kept = false
    try {
      kept = (await window.installUpdate(captured.id)) === "kept"
    } catch (error) {
      // The rejection carries main's English reason inside Electron's IPC
      // wrapper. When main also published the failure, its translated reason
      // is already on screen; otherwise the player gets the general one.
      console.error("Update installation failed:", error)
      if (!presentation.reported)
        installationFailure(
          t("app:_trn_update_install_failed_description"),
          presentation
        )
    } finally {
      if (installingReady === captured.id) installingReady = undefined
    }
    // The user chose to keep GDLauncher open: the update is still ready.
    if (kept && installingPresentation === presentation) {
      installingPresentation = undefined
      showPendingUpdateToast()
    }
  }
  installingPresentation = undefined
  toast.success(<UpdateReadyTitle />, {
    id: updateNotice.id(),
    description: <UpdateReadyDescription />,
    duration: Infinity,
    closeButton: true,
    action: {
      label: <InstallButtonLabel />,
      onClick: install
    },
    cancel: {
      label: <LaterButtonLabel />,
      onClick: updateNotice.pressed
    }
  })
}

let isShowingDownloadToast = false

async function restartAfterFailedInstall() {
  try {
    await window.relaunch()
  } catch (error) {
    console.error("Restart after a failed update install failed:", error)
    toast.error(i18n.t("settings:_trn_restart_failed"))
  }
}
/** The core was stopped for an install that did not go through and nothing
 *  starts it again, so the launcher cannot be used until it restarts. */
function showRestartRequired() {
  toast.error(i18n.t("app:_trn_update_failed"), {
    id: checkNotice.id(),
    description: t("app:_trn_update_restart_required_description"),
    duration: Infinity,
    closeButton: true,
    action: {
      label: i18n.t("settings:_trn_restart_app"),
      onClick: (press?: unknown) => {
        checkNotice.pressed(press)
        return restartAfterFailedInstall()
      }
    }
  })
}

function DownloadProgress() {
  return (
    <div class="flex flex-col gap-2 w-full">
      <div class="flex items-center justify-between text-sm">
        <span>{`${Math.round(downloadProgress())}%`}</span>
      </div>
      <Progress value={downloadProgress()} size="small" />
    </div>
  )
}

/** A Windows copy unpacked from the ZIP, which nothing updates. */
let portable = false
/** The newer version a portable copy was last told of. */
let versionToldToPortable: string | undefined
const updateCapability = (async () => {
  try {
    const os = await window.getCurrentOS()
    setSupportsAutoUpdate(os.supportsAutoUpdate)
    setUpdateAsksForPassword(!!os.updateAsksForPassword)
    portable = !!os.portable
  } catch {
    setSupportsAutoUpdate(false)
  }
})()

let lastUpdateRevision = -1
/** The core was stopped for an install that failed: until GDLauncher
 *  restarts, the restart notice stands in for every update notice. */
let restartNeeded = false
const receiveUpdateState = (stateData: UpdateStateData) => {
  if (
    !Number.isSafeInteger(stateData.revision) ||
    stateData.revision <= lastUpdateRevision
  )
    return
  lastUpdateRevision = stateData.revision
  lastUpdatePhase = stateData.state
  restartNeeded = !!stateData.restartRequired
  const previousReadyId = pendingReady?.id
  pendingReady = stateData.readyUpdate ?? undefined
  setPendingUpdateOlder(!!pendingReady?.older)
  const keepReady = !!pendingReady && supportsAutoUpdate()
  if (keepReady) {
    setHasPendingUpdate(true)
    setPendingUpdateVersion(pendingReady!.version)
    // The first state can arrive after a later check changed the phase. Show
    // the notice only for a ready update not seen before, so a closed notice
    // stays closed.
    if (
      previousReadyId !== pendingReady!.id &&
      stateData.state !== "downloaded"
    )
      showPendingUpdateToast()
  }
  if (
    !keepReady &&
    !["downloading", "downloaded", "manual-update"].includes(stateData.state)
  ) {
    setHasPendingUpdate(false)
    setPendingUpdateVersion(null)
    setDownloadingVersion("...")
    setDownloadProgress(0)
    // A failure may take over the notice instead of closing it.
    if (stateData.state !== "error") updateNotice.close()
    // A check in progress leaves the manual download notice up; its result
    // decides whether the offer still stands.
    if (stateData.state !== "checking") manualNotice.close()
  }
  switch (stateData.state) {
    case "idle":
      setIsCheckingForUpdates(false)
      isShowingDownloadToast = false
      break

    case "no-update": {
      setIsCheckingForUpdates(false)
      isShowingDownloadToast = false

      const wasManualCheck = isManualCheck()
      setIsManualCheck(false)

      if (wasManualCheck) {
        toast.success(i18n.t("app:_trn_update_up_to_date"), {
          id: checkNotice.id(),
          description: i18n.t("app:_trn_update_latest_version", {
            version: __APP_VERSION__
          }),
          duration: 5000
        })
      }
      break
    }

    case "checking":
      setIsCheckingForUpdates(true)
      setDownloadProgress(0)
      break

    case "manual-update":
    case "downloading": {
      if (keepReady) break
      installingPresentation = undefined
      setHasPendingUpdate(false)
      setPendingUpdateVersion(null)
      setIsCheckingForUpdates(false)
      // A restart notice stays: a later download does not bring the core back.
      if (!stateData.restartRequired) checkNotice.close()
      const wasManualCheck = isManualCheck()
      setIsManualCheck(false)

      const version = stateData.updateInfo?.version || "..."
      setDownloadingVersion(version)
      setDownloadProgress(stateData.progress)

      if (
        stateData.state === "downloading" &&
        supportsAutoUpdate() &&
        !restartNeeded
      ) {
        // Add class to suppress animation on updates (not initial creation)
        const isUpdate = isShowingDownloadToast
        isShowingDownloadToast = true

        // Re-create toast on every progress update to show current progress
        // (somoto doesn't maintain SolidJS reactivity for already-rendered content)
        toast.loading(<DownloadingTitle />, {
          id: updateNotice.id(),
          description: <DownloadProgress />,
          duration: Infinity,
          closeButton: false,
          action: undefined,
          cancel: undefined,
          className: isUpdate ? "toast-no-animate" : undefined
        })
      } else if (
        stateData.updateInfo?.downloadUrl &&
        (!isShowingDownloadToast || wasManualCheck)
      ) {
        // For builds without auto-update, show the manual download link.
        // Automatic checks show it once and leave it closed after the player
        // closed it; a check the player asks for always answers with it.
        isShowingDownloadToast = true
        toast(<ManualUpdateTitle version={version} />, {
          id: manualNotice.id(),
          description: <ManualUpdateDescription />,
          duration: Infinity,
          action: {
            label: <CopyLinkButtonLabel />,
            onClick: async (press?: unknown) => {
              manualNotice.pressed(press)
              try {
                await navigator.clipboard.writeText(
                  stateData.updateInfo!.downloadUrl!
                )
                toast.success(i18n.t("app:_trn_update_link_copied"), {
                  duration: 3000
                })
              } catch (error) {
                console.error("Failed to copy to clipboard:", error)
                toast.error(i18n.t("app:_trn_update_copy_failed"), {
                  description: i18n.t(
                    "app:_trn_update_copy_failed_description"
                  ),
                  duration: 3000
                })
              }
            }
          }
        })
      }
      break
    }

    case "downloaded":
      if (!stateData.restartRequired) checkNotice.close()
      setIsCheckingForUpdates(false)
      isShowingDownloadToast = false

      if (keepReady) {
        const ver = pendingReady!.version
        setHasPendingUpdate(true)
        setPendingUpdateVersion(ver)
        // A later check downloads the update that is already ready again,
        // under the same id. Its notice was shown, and perhaps closed with
        // Later; the badge and a check the player asks for bring it back.
        // With the core stopped the restart notice already says what helps.
        if (restartNeeded) updateNotice.close()
        else if (previousReadyId !== pendingReady!.id) showPendingUpdateToast()
      }
      break

    case "unsupported": {
      setIsCheckingForUpdates(false)
      isShowingDownloadToast = false
      const wasManualCheck = isManualCheck()
      setIsManualCheck(false)
      // This copy cannot update itself (an unpacked build, or a package
      // GDLauncher did not make). A check the player asked for says why and
      // where to get the latest version. Automatic checks at launch and every
      // 30 minutes stay quiet where a package manager may do the updating; a
      // portable copy has nothing else, so it is told of each newer version
      // once.
      const version = stateData.updateInfo?.version
      if (
        !wasManualCheck &&
        (!portable || !version || version === versionToldToPortable)
      )
        break
      if (portable) versionToldToPortable = version
      toast.info(
        version
          ? i18n.t("app:_trn_update_version", { version })
          : i18n.t("app:_trn_update_check_failed"),
        {
          id: checkNotice.id(),
          description: updateErrorText(
            stateData.error,
            "app:_trn_update_unavailable_check_failed_description"
          ),
          duration: 8000,
          closeButton: true,
          // Only a check that could not finish is worth repeating.
          action: version
            ? undefined
            : {
                label: i18n.t("general:_trn_retry"),
                onClick: (press?: unknown) => {
                  checkNotice.pressed(press)
                  return manualCheckForUpdates(lastReleaseChannel)
                }
              }
        }
      )
      break
    }

    case "error": {
      setIsCheckingForUpdates(false)
      isShowingDownloadToast = false
      const wasManualCheck = isManualCheck()
      setIsManualCheck(false)
      // The core is stopped, so only a restart helps: its notice is the one
      // notice. After the restart a check offers the update again.
      if (stateData.restartRequired) {
        if (installingPresentation) installingPresentation.reported = true
        installingPresentation = undefined
        updateNotice.close()
        showRestartRequired()
        break
      }
      // An installer that fails to start (antivirus, a locked file) reports
      // the same code as a failed download, but the update is already on
      // disk, so the player is not sent to check their connection.
      const installerFailed =
        !!installingPresentation && stateData.error?.code === "update-failed"
      let said = false
      if (installingPresentation)
        said = installationFailure(
          installerFailed
            ? t("app:_trn_update_install_failed_description")
            : updateErrorText(
                stateData.error,
                "app:_trn_update_install_failed_description"
              ),
          installingPresentation
        )
      else if (previousReadyId !== undefined && !keepReady)
        said = installationFailure(
          updateErrorText(
            stateData.error,
            "app:_trn_update_prepare_failed_description"
          ),
          {
            id: previousReadyId,
            retry: () => manualCheckForUpdates(lastReleaseChannel)
          }
        )

      if (!keepReady && !said) updateNotice.close()
      // Said once: the notice above carries the reason, and the button that
      // installs or checks again.
      if (said) {
        checkNotice.close()
        break
      }
      // Nothing was downloading or installing: the release server could not
      // be reached. The checks GDLauncher makes by itself, at launch and
      // every 30 minutes, stay quiet and try again; a check the player asked
      // for is answered.
      const checkFailed = stateData.error?.code === "check-failed"
      if (checkFailed && !wasManualCheck) break
      toast.error(
        i18n.t(
          checkFailed
            ? "app:_trn_update_check_failed"
            : "app:_trn_update_failed"
        ),
        {
          id: checkNotice.id(),
          description: installerFailed
            ? t("app:_trn_update_install_failed_description")
            : updateErrorText(
                stateData.error,
                "app:_trn_update_failed_description"
              ),
          duration: 8000,
          closeButton: true,
          action: !keepReady
            ? {
                label: i18n.t("general:_trn_retry"),
                onClick: (press?: unknown) => {
                  checkNotice.pressed(press)
                  return manualCheckForUpdates(lastReleaseChannel)
                }
              }
            : undefined
        }
      )
      break
    }
  }
}
window.onUpdateStateChanged((_, stateData) => {
  void updateCapability.then(() => receiveUpdateState(stateData))
})
void updateCapability
  .then(() => window.getUpdateState())
  .then((state) => {
    if (state) receiveUpdateState(state)
  })
  .catch(() => {})

/** The check made at startup and every 30 minutes. None runs while the core
 *  is stopped: nothing it finds can be installed before the restart, and the
 *  restart checks again. */
export function automaticCheck(channel: FEReleaseChannel) {
  if (restartNeeded) return
  try {
    window.checkForUpdates(channel)
  } catch (error) {
    console.error("Failed to trigger automatic update check:", error)
  }
}

export const checkForUpdates = async () => {
  const settings = rspc.createQuery(() => ({
    queryKey: ["settings.getSettings"]
  }))

  const releaseChannel = createMemo(() => settings.data?.releaseChannel)
  createEffect(() => {
    const channel = releaseChannel()
    if (!channel) return
    lastReleaseChannel = channel

    automaticCheck(channel)
    const updateCheckInterval = setInterval(
      () => automaticCheck(channel),
      60 * 30 * 1000
    )
    onCleanup(() => {
      clearInterval(updateCheckInterval)
    })
  })
}

/**
 * The older release a check on `channel` would go back to, or null when there
 * is nothing to ask. Never rejects, and gives up on a channel that does not
 * answer: the control that asked must not be left waiting.
 */
async function olderReleaseOn(
  channel: FEReleaseChannel
): Promise<string | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return (
      (await Promise.race([
        window.olderRelease?.(channel),
        new Promise<null>((resolve) => {
          timer = setTimeout(resolve, 5000, null)
        })
      ])) ?? null
    )
  } catch (error) {
    console.error("Failed to read the channel's latest version:", error)
    return null
  } finally {
    clearTimeout(timer)
  }
}

function announceRequestedCheck() {
  setIsManualCheck(true)
  setIsCheckingForUpdates(true)

  toast.loading(<CheckingTitle />, {
    id: checkNotice.id(),
    description: <CheckingDescription />,
    duration: Infinity
  })
}

/** A check the user asked for. `older` says they agreed to go back. */
async function requestedCheck(releaseChannel: FEReleaseChannel, older = false) {
  try {
    const result = await (older
      ? window.checkForUpdates(releaseChannel, true)
      : window.checkForUpdates(releaseChannel))

    if (
      result &&
      ["unsupported", "manual-update", "no-update", "error"].includes(
        result.status
      )
    ) {
      receiveUpdateState(result.currentState)
      return
    }

    if (result?.status === "busy") {
      setIsManualCheck(false)
      setIsCheckingForUpdates(false)
      toast.info(i18n.t("app:_trn_update_in_progress"), {
        id: checkNotice.id(),
        description: i18n.t("app:_trn_update_in_progress_description"),
        duration: 5000
      })
      return
    }

    if (result?.status === "snapshot-version") {
      setIsManualCheck(false)
      setIsCheckingForUpdates(false)
      toast.info(i18n.t("app:_trn_update_snapshot"), {
        id: checkNotice.id(),
        description: i18n.t("app:_trn_update_snapshot_description"),
        duration: 5000
      })
      return
    }
  } catch (error) {
    console.error("Failed to trigger update check:", error)
    setIsManualCheck(false)
    setIsCheckingForUpdates(false)

    toast.error(i18n.t("app:_trn_update_check_failed"), {
      id: checkNotice.id(),
      description: i18n.t("app:_trn_update_check_failed_description"),
      duration: 5000
    })
  }
}

/** The check that follows a yes to going back to an older release. */
async function goBackCheck(releaseChannel: FEReleaseChannel) {
  lastReleaseChannel = releaseChannel
  announceRequestedCheck()
  await requestedCheck(releaseChannel, true)
}

export const manualCheckForUpdates = async (
  releaseChannel: FEReleaseChannel
) => {
  lastReleaseChannel = releaseChannel
  if (isCheckingForUpdates()) {
    return
  }

  try {
    const currentState = await window.getUpdateState()
    // A check cannot bring the stopped core back; the notice says what does.
    if (currentState?.restartRequired) {
      showRestartRequired()
      return
    }
    if (currentState?.readyUpdate && supportsAutoUpdate()) {
      receiveUpdateState(currentState)
      showPendingUpdateToast()
      return
    }
  } catch (error) {
    console.error("Failed to get update state:", error)
  }

  announceRequestedCheck()

  // On a channel below this build's, the latest release can be an older one.
  // No check takes it by itself: the user is asked, and only a yes checks.
  const older = await olderReleaseOn(releaseChannel)
  if (older !== null) {
    setIsManualCheck(false)
    setIsCheckingForUpdates(false)
    checkNotice.close()
    askOlderRelease({
      version: older,
      channel: releaseChannel,
      confirm: () => void goBackCheck(releaseChannel)
    })
    return
  }

  await requestedCheck(releaseChannel)
}

/**
 * Changes the Release Channel setting. A channel below this build's whose
 * latest release is older asks first; `save` runs only after a yes, so
 * closing the question leaves the setting where it was.
 */
export async function chooseReleaseChannel(
  releaseChannel: FEReleaseChannel,
  save: () => void
) {
  const older = await olderReleaseOn(releaseChannel)
  if (older === null) {
    save()
    return
  }
  askOlderRelease({
    version: older,
    channel: releaseChannel,
    // The saved setting starts a check of its own, which never goes back. It
    // has to find the agreed one already under way, so that one goes first.
    confirm: () => void goBackCheck(releaseChannel).finally(save)
  })
}

export default checkForUpdates
