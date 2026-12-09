import type { IpcRenderer } from "electron"
import type { DatabaseBackup } from "../main/utils/coreOutput"
import {
  recoveryCase,
  RESET_TEXT,
  RESTORE_NOTE,
  type RecoveryAction,
  type RecoveryCause
} from "./recoveryCases"
import {
  ICONS,
  LOGO_MARK,
  LOGO_OUTLINE,
  RECOVERY_STYLE,
  type IconName
} from "./recoveryMarkup"
import {
  followRecoveryUpdate,
  updateButtonView,
  updateLinkView
} from "./recoveryUpdate"
import { revealedResetClick } from "./resetButton"
import { restartClick } from "./restartButton"
import {
  backupDate,
  recoverRestoreClick,
  restoreSnapshotClick
} from "./restoreButton"

const DISCORD_URL = "https://discord.gdlauncher.com"

const CONTROLS: Record<
  RecoveryAction,
  { id: string; testId?: string; icon: IconName; label: string }
> = {
  restart: {
    id: "restart-btn",
    testId: "recovery-retry-button",
    icon: "restart",
    label: "Restart GDLauncher"
  },
  update: {
    id: "check-updates-btn",
    testId: "recovery-check-updates-button",
    icon: "update",
    label: "Check for updates"
  },
  restore: {
    id: "restore-snapshot-btn",
    testId: "recovery-restore-snapshot-button",
    icon: "restore",
    label: "Restore the copy"
  },
  recover: {
    id: "recover-restore-btn",
    testId: "recovery-recover-restore-button",
    icon: "restore",
    label: "Recover database"
  },
  discord: { id: "discord-btn", icon: "help", label: "Get help on Discord" },
  reset: {
    id: "reset-db-btn",
    testId: "recovery-reset-db-button",
    icon: "trash",
    label: "Reset database"
  }
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attributes: { class?: string; id?: string; testId?: string } = {},
  text?: string
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag)
  if (attributes.class) element.className = attributes.class
  if (attributes.id) element.id = attributes.id
  if (attributes.testId) element.dataset.testid = attributes.testId
  if (text !== undefined) element.textContent = text
  return element
}

/** A button with an icon and a label; the icon is one of the fixed ones. */
function iconButton(
  icon: IconName,
  label: string,
  attributes: { class: string; id: string; testId?: string }
) {
  const button = el("button", attributes)
  button.type = "button"
  button.innerHTML = ICONS[icon]
  button.append(el("span", {}, label))
  return button
}

/**
 * The button as the click helpers and the update presenters see it: they only
 * set properties, and the text they set goes to the label beside the icon.
 */
function labelled(button: HTMLButtonElement): HTMLButtonElement {
  const label = button.lastElementChild!
  return new Proxy(button, {
    get: (target, key) =>
      key === "textContent" ? label.textContent : Reflect.get(target, key),
    set: (target, key, value) =>
      key === "textContent"
        ? ((label.textContent = value), true)
        : Reflect.set(target, key, value)
  })
}

/** Shows `text` on the label for two seconds, then `label` again. */
function flash(button: HTMLButtonElement, text: string, label: string) {
  button.lastElementChild!.textContent = text
  setTimeout(() => {
    button.lastElementChild!.textContent = label
  }, 2000)
}

/**
 * Draws the screen shown when GDLauncher cannot start into `root`, replacing
 * what it held: on the left what went wrong and the one thing to do, on the
 * right the log. The path line and the update check fill in afterwards.
 */
export function showRecoveryScreen(input: {
  root: HTMLElement
  ipc: Pick<IpcRenderer, "invoke" | "on">
  cause: RecoveryCause
  testId: "recovery-fatal-screen" | "recovery-backwards-migration-screen"
  log: string
  version: string
  moduleName: string
  /** Resolves to the database file's path; may reject or never settle. */
  databasePath: Promise<string>
  backup?: DatabaseBackup
}): void {
  const { ipc, backup } = input
  const shown = recoveryCase(input.cause)

  const screen = el("div", { testId: input.testId })
  screen.setAttribute("data-recovery-screen", "")

  // Left pane: the case, or the reset question in its place.
  const left = el("section", { class: "rs-left" })
  left.innerHTML = LOGO_OUTLINE + LOGO_MARK
  const middle = el("div", { class: "rs-mid" })
  const caseBox = el("div", { class: "rs-case", id: "recovery-case" })
  const primaryBox = el("div", { class: "rs-primary" })
  const actionError = el("div", {
    class: "rs-error",
    id: "recovery-action-error"
  })
  actionError.setAttribute("role", "alert")

  const control = (action: RecoveryAction, primary: boolean) => {
    const spec = CONTROLS[action]
    let label = spec.label
    if (action === "restart" && !primary) label = "Restart"
    if (action === "restore" && backup)
      label = `Restore the copy from ${backupDate(backup.takenAt)}`
    const button = iconButton(spec.icon, label, {
      class: primary ? "rs-btn" : "rs-link",
      id: spec.id,
      testId: spec.testId
    })
    button.setAttribute(primary ? "data-primary" : "data-link", "")
    return button
  }

  const primary = control(shown.primary, true)
  primaryBox.append(primary)
  const status = el("div", {
    class: "rs-status",
    id: "update-status-text",
    testId: "recovery-update-status"
  })
  const progress = el("div", {
    class: "rs-progress",
    id: "update-progress-container"
  })
  const bar = el("div", { class: "rs-bar", id: "update-progress-bar" })
  if (shown.primary === "update") {
    status.setAttribute("role", "status")
    progress.style.display = "none"
    progress.append(bar)
    primaryBox.append(status, progress)
  }
  if (shown.primary === "restore")
    primaryBox.append(el("p", { class: "rs-note" }, RESTORE_NOTE))
  primaryBox.append(actionError)

  const links = el("div", { class: "rs-links" })
  const controls = new Map<RecoveryAction, HTMLButtonElement>([
    [shown.primary, primary]
  ])
  for (const action of shown.links) {
    const link = control(action, false)
    controls.set(action, link)
    links.append(link)
  }

  caseBox.append(
    el("h1", { class: "rs-h", id: "recovery-headline" }, shown.headline),
    el("p", { class: "rs-lead", id: "recovery-sentence" }, shown.sentence),
    primaryBox,
    links
  )
  middle.append(caseBox)

  left.append(
    middle,
    el(
      "div",
      { class: "rs-ver", id: "recovery-version" },
      `GDLauncher ${input.version}`
    )
  )

  // Right pane: the log and where the database is.
  const right = el("section", { class: "rs-right" })
  const top = el("div", { class: "rs-top" })
  const copy = iconButton("copy", "Copy", {
    class: "rs-iconbtn",
    id: "copy-error-detail-btn"
  })
  top.append(el("span", {}, "What happened"), copy)
  const pathLine = el("span", { id: "recovery-db-path" })
  const openFolder = iconButton("folder", "Open folder", {
    class: "rs-iconbtn",
    id: "open-db-folder-btn"
  })
  openFolder.style.display = "none"
  const pathRow = el("div", { class: "rs-path" })
  pathRow.append(pathLine, openFolder)
  right.append(
    top,
    el(
      "div",
      {
        class: "rs-log",
        id: "error-detail-content",
        testId: "recovery-error-detail"
      },
      input.log
    ),
    pathRow
  )

  screen.append(el("style", {}, RECOVERY_STYLE), left, right)
  input.root.replaceChildren(screen)

  // What each control does.
  for (const [action, button] of controls) {
    switch (action) {
      case "restart":
        button.addEventListener(
          "click",
          restartClick(button, actionError, () => ipc.invoke("relaunch"))
        )
        break
      case "discord":
        button.addEventListener("click", () => {
          void ipc.invoke("openExternalLink", DISCORD_URL)
        })
        break
      case "restore":
        if (backup)
          button.addEventListener(
            "click",
            restoreSnapshotClick(labelled(button), actionError, () =>
              ipc.invoke("restoreDbSnapshotAndRestart", backup.path)
            )
          )
        break
      case "recover":
        button.addEventListener(
          "click",
          recoverRestoreClick(labelled(button), actionError, () =>
            ipc.invoke("recoverInterruptedDbRestore")
          )
        )
        break
      case "update": {
        const show =
          button === primary
            ? updateButtonView({
                button: labelled(button),
                status,
                progress,
                bar
              })
            : updateLinkView(labelled(button))
        // A click works before main has answered; the check fills in later.
        const { click } = followRecoveryUpdate({ ipc, show })
        button.addEventListener("click", () => void click())
        break
      }
      case "reset": {
        const confirm = el(
          "button",
          {
            class: "rs-btn rs-danger",
            id: "reset-db-confirm-btn",
            testId: "recovery-reset-db-confirm-button"
          },
          "Reset database"
        )
        const cancel = el(
          "button",
          { class: "rs-btn rs-ghost", id: "reset-db-cancel-btn" },
          "Cancel"
        )
        const error = el("div", { class: "rs-error", id: "reset-db-error" })
        error.setAttribute("role", "alert")
        const row = el("div", { class: "rs-row" })
        row.append(confirm, cancel)
        const buttons = el("div", { class: "rs-primary" })
        buttons.append(
          row,
          el("p", { class: "rs-note" }, RESET_TEXT.note),
          error
        )
        const panel = el("div", { class: "rs-case", id: "reset-db-panel" })
        panel.append(
          el("h1", { class: "rs-h" }, RESET_TEXT.headline),
          el("p", { class: "rs-lead" }, RESET_TEXT.sentence),
          buttons
        )
        middle.append(panel)
        revealedResetClick({
          open: button,
          panel,
          confirm,
          cancel,
          error,
          invoke: () => ipc.invoke("deleteDbAndRestart"),
          hide: [caseBox]
        })
        break
      }
    }
  }

  copy.addEventListener("click", async () => {
    await navigator.clipboard.writeText(
      `GDLauncher ${input.version} (${input.moduleName})\n\n${input.log}`
    )
    flash(copy, "Copied!", "Copy")
  })

  let databasePath: string | undefined
  openFolder.addEventListener("click", async () => {
    if (databasePath === undefined) return
    await ipc.invoke("openFolder", databasePath)
    flash(openFolder, "Opened!", "Open folder")
  })
  input.databasePath.then(
    (path) => {
      databasePath = path
      pathLine.textContent = path
      openFolder.style.display = ""
    },
    () => {}
  )
}
