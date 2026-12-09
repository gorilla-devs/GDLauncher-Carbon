import type { IpcRenderer } from "electron"
import type { UpdateStateData } from "../main/utils/updateState"
import { installReadyUpdateAction } from "./installReadyUpdate"
import { NO_NEWER_VERSION } from "./recoveryCases"

export type UpdateView =
  | { state: "idle" }
  | { state: "checking" }
  | { state: "downloading"; version?: string; percent: number }
  | { state: "ready"; version?: string }
  | { state: "no-update" }
  | { state: "manual-update"; version?: string }
  /** `install` when installing a downloaded update failed, `check` for any
   * other failure, main's own included. */
  | { state: "error"; kind: "check" | "install"; message: string }
  | { state: "snapshot" }

const CHECK_FAILED = "Failed to check for updates"

/**
 * Follows main's update state and reports what to show for it. It checks at
 * once when nothing has been checked yet. `click` is what a click on the control
 * does and works at once, checking for updates until main's state has arrived;
 * `ready` settles when that state has been read, and checked if it was idle.
 * `ready` never rejects.
 *
 * The core is down on these screens, so main picks the channel: the one last
 * checked, else this build's own, and never an older release.
 */
export function followRecoveryUpdate(io: {
  ipc: Pick<IpcRenderer, "invoke" | "on">
  show: (view: UpdateView) => void
}): { click: () => Promise<void>; ready: Promise<void> } {
  let current: UpdateView = { state: "idle" }
  let downloadUrl: string | null = null
  let readyDownloadId: number | undefined
  let lastUpdateRevision = -1

  const show = (view: UpdateView) => {
    current = view
    io.show(view)
  }

  const receiveUpdateState = (stateData: UpdateStateData) => {
    if (
      !Number.isSafeInteger(stateData.revision) ||
      stateData.revision <= lastUpdateRevision
    )
      return
    lastUpdateRevision = stateData.revision
    readyDownloadId = stateData.readyUpdate?.id
    downloadUrl = null
    if (
      stateData.readyUpdate &&
      !["error", "unsupported"].includes(stateData.state)
    ) {
      show({ state: "ready", version: stateData.readyUpdate.version })
      return
    }
    const version = stateData.updateInfo?.version
    switch (stateData.state) {
      case "downloaded":
        show({ state: "ready", version })
        break
      case "downloading":
        show({
          state: "downloading",
          version,
          percent: stateData.progress || 0
        })
        break
      case "manual-update":
        downloadUrl = stateData.updateInfo?.downloadUrl || null
        show({ state: "manual-update", version })
        break
      case "error":
      case "unsupported":
        show({
          state: "error",
          kind: "check",
          message: stateData.error?.message || "Update check failed"
        })
        break
      case "checking":
      case "no-update":
      case "idle":
        show({ state: stateData.state })
        break
    }
  }

  const checkForUpdates = async () => {
    show({ state: "checking" })
    try {
      const result = await io.ipc.invoke("checkForUpdatesFromRecovery")
      if (result?.status === "snapshot-version") show({ state: "snapshot" })
      else if (result?.currentState) receiveUpdateState(result.currentState)
    } catch (error) {
      console.error("Update check failed:", error)
      show({ state: "error", kind: "check", message: CHECK_FAILED })
    }
  }

  const installReady = installReadyUpdateAction(
    () => readyDownloadId,
    (id) => io.ipc.invoke("installUpdate", id),
    (message) => show({ state: "error", kind: "install", message })
  )

  io.ipc.on("gd-update-state-changed", (_, stateData) =>
    receiveUpdateState(stateData)
  )
  const ready = (async () => {
    try {
      const currentState = await io.ipc.invoke("getUpdateState")
      if (currentState?.state === "idle") await checkForUpdates()
      else if (currentState) receiveUpdateState(currentState)
    } catch (error) {
      console.error("Update check failed:", error)
      show({ state: "error", kind: "check", message: CHECK_FAILED })
    }
  })()

  const click = async () => {
    const state = current.state
    if (state === "error" && readyDownloadId !== undefined) {
      await installReady()
    } else if (
      state === "idle" ||
      state === "error" ||
      state === "no-update" ||
      state === "snapshot"
    ) {
      await checkForUpdates()
    } else if (state === "manual-update" && downloadUrl) {
      // A refused clipboard leaves the link where it is for another try.
      await navigator.clipboard.writeText(downloadUrl).catch((error) => {
        console.error("Copying the download link failed:", error)
      })
    } else if (state === "ready") {
      await installReady()
    }
  }

  return { click, ready }
}

const updateName = (version?: string) =>
  version ? `Update ${version}` : "The update"

type Control = Pick<HTMLButtonElement, "disabled" | "textContent"> & {
  style: Pick<CSSStyleDeclaration, "display" | "opacity" | "background">
}

const enable = (control: Control, enabled: boolean) => {
  control.disabled = !enabled
  control.style.opacity = enabled ? "1" : "0.6"
}

/** Draws the update check as the screen's main button, with a status line and
 * a progress bar. */
export function updateButtonView(io: {
  button: Control
  status: Pick<HTMLElement, "textContent">
  progress: { style: Pick<CSSStyleDeclaration, "display"> }
  bar: { style: Pick<CSSStyleDeclaration, "width"> }
}): (view: UpdateView) => void {
  const { button, status, progress, bar } = io
  return (view) => {
    button.style.display = ""
    button.style.background = "rgb(var(--primary-500))"
    progress.style.display = "none"
    status.textContent = ""
    switch (view.state) {
      case "idle":
        button.textContent = "Check for updates"
        enable(button, true)
        break
      case "checking":
        button.textContent = "Checking…"
        enable(button, false)
        break
      case "downloading": {
        const percent = Math.round(view.percent)
        button.textContent = `Downloading ${view.version ?? "update"}…`
        enable(button, false)
        progress.style.display = "block"
        bar.style.width = `${percent}%`
        break
      }
      case "ready":
        button.textContent = "Apply and restart"
        enable(button, true)
        button.style.background = "rgb(var(--green-500))"
        status.textContent = `${updateName(view.version)} is ready.`
        break
      case "no-update":
        button.textContent = "Check for updates"
        enable(button, true)
        status.textContent = NO_NEWER_VERSION
        break
      case "manual-update":
        button.textContent = "Copy link"
        enable(button, true)
        status.textContent = `${updateName(view.version)} is available.`
        break
      case "error":
        button.textContent = "Retry"
        enable(button, true)
        status.textContent = view.message
        break
      case "snapshot":
        button.style.display = "none"
        status.textContent = NO_NEWER_VERSION
        break
    }
  }
}

/**
 * Draws the update check as a quiet link. A failed install matters too much
 * for a tooltip, so its reason goes to `report`, which shows it on the screen;
 * `report("")` takes it away once a later view replaces that failure.
 */
export function updateLinkView(
  link: Control & Pick<HTMLButtonElement, "title" | "dataset">,
  report: (message: string) => void = () => {}
): (view: UpdateView) => void {
  let reported = false
  return (view) => {
    link.style.display = ""
    link.title = ""
    link.dataset.state = view.state
    const installFailed = view.state === "error" && view.kind === "install"
    if (reported && !installFailed) {
      reported = false
      report("")
    }
    switch (view.state) {
      case "idle":
        link.textContent = "Check for updates"
        enable(link, true)
        break
      case "checking":
        link.textContent = "Checking for updates…"
        enable(link, false)
        break
      case "downloading":
        link.textContent = `Downloading ${view.version ?? "update"}, ${Math.round(view.percent)} %`
        enable(link, false)
        break
      case "ready":
        link.textContent = `${updateName(view.version)} is ready. Apply and restart`
        enable(link, true)
        break
      case "no-update":
        link.textContent = "No update found"
        enable(link, true)
        break
      case "manual-update":
        link.textContent = `${updateName(view.version)} is available. Copy download link`
        enable(link, true)
        break
      case "error":
        if (view.kind === "install") {
          link.textContent = "The update could not be installed. Retry"
          reported = true
          report(view.message)
        } else {
          link.textContent = "Update check failed"
          link.title = view.message
        }
        enable(link, true)
        break
      case "snapshot":
        link.style.display = "none"
        break
    }
  }
}
