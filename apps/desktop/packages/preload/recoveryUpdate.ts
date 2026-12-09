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
  | { state: "error"; message: string }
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
      show({ state: "error", message: CHECK_FAILED })
    }
  }

  const installReady = installReadyUpdateAction(
    () => readyDownloadId,
    (id) => io.ipc.invoke("installUpdate", id),
    (message) => show({ state: "error", message })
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
      show({ state: "error", message: CHECK_FAILED })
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
      await navigator.clipboard.writeText(downloadUrl)
    } else if (state === "ready") {
      await installReady()
    }
  }

  return { click, ready }
}

const updateName = (version?: string) =>
  version ? `Update ${version}` : "The update"

const enable = (
  control: { disabled: boolean; style: CSSStyleDeclaration },
  enabled: boolean
) => {
  control.disabled = !enabled
  control.style.opacity = enabled ? "1" : "0.6"
}

/** Draws the update check as the screen's main button, with a status line and
 * a progress bar. */
export function updateButtonView(io: {
  button: HTMLButtonElement
  status: HTMLElement
  progress: HTMLElement
  bar: HTMLElement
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

/** Draws the update check as a quiet link. */
export function updateLinkView(
  link: HTMLButtonElement
): (view: UpdateView) => void {
  return (view) => {
    link.style.display = ""
    link.title = ""
    link.dataset.state = view.state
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
        link.textContent = "Update check failed"
        link.title = view.message
        enable(link, true)
        break
      case "snapshot":
        link.style.display = "none"
        break
    }
  }
}

/**
 * The update check of the screens shown when the launcher cannot start, as one
 * button with a status line and a progress bar.
 */
export async function recoveryUpdateCheck(io: {
  ipc: Pick<IpcRenderer, "invoke" | "on">
  button: HTMLButtonElement
  status: HTMLElement
  progress: HTMLElement
  bar: HTMLElement
  /** The status line before anything was checked. */
  idle: string
  /** Fills the status line when the channel has nothing newer. */
  noUpdate: (status: HTMLElement) => void
  /** Whether the status sits on one line beside the button. */
  oneLine: boolean
}) {
  const { button, status, progress, bar } = io
  const line = (value: "nowrap" | "normal") => {
    status.style.whiteSpace = io.oneLine ? value : "normal"
  }
  const version = (view: { version?: string }) => `v${view.version || "..."}`

  const show = (view: UpdateView) => {
    if (view.state !== "downloading") bar.style.width = "0%"
    switch (view.state) {
      case "idle":
        status.textContent = io.idle
        line("nowrap")
        progress.style.display = "none"
        button.textContent = "Check for Updates"
        button.disabled = false
        button.style.opacity = "1"
        button.style.background = "rgb(var(--primary-500))"
        break
      case "checking":
        status.textContent = "Checking for updates..."
        line("nowrap")
        progress.style.display = "none"
        button.textContent = "Checking..."
        button.disabled = true
        button.style.opacity = "0.6"
        break
      case "manual-update":
        status.textContent = `Update ${version(view)} available. Copy the download link to update manually.`
        progress.style.display = "none"
        button.textContent = "Copy Link"
        button.disabled = false
        button.style.opacity = "1"
        break
      case "downloading":
        status.textContent = `Downloading ${version(view)}`
        line("nowrap")
        progress.style.display = "block"
        bar.style.width = `${Math.round(view.percent)}%`
        button.textContent = "Downloading..."
        button.disabled = true
        button.style.opacity = "0.6"
        break
      case "ready":
        status.textContent = `Update ${version(view)} ready`
        line("nowrap")
        progress.style.display = "none"
        button.textContent = "Apply & Restart"
        button.disabled = false
        button.style.opacity = "1"
        button.style.background = "rgb(var(--green-500))"
        break
      case "no-update":
        io.noUpdate(status)
        line("normal")
        progress.style.display = "none"
        button.textContent = "Check for Updates"
        button.disabled = false
        button.style.opacity = "1"
        button.style.background = "rgb(var(--primary-500))"
        break
      case "snapshot":
      case "error":
        status.textContent =
          view.state === "snapshot"
            ? "Snapshot builds do not support update checks."
            : view.message
        line("nowrap")
        progress.style.display = "none"
        button.textContent = "Retry"
        button.disabled = false
        button.style.opacity = "1"
        button.style.background = "rgb(var(--primary-500))"
        break
    }
  }

  const { click, ready } = followRecoveryUpdate({ ipc: io.ipc, show })
  button.addEventListener("click", click)
  await ready
}
