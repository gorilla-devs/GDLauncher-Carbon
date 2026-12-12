import type { ShutdownChoice, ShutdownView } from "./shutdownFlow"

export interface PromptWindow {
  isDestroyed(): boolean
  show(): void
  focus(): void
  webContents: { send(channel: string, ...args: unknown[]): void }
}
/** Sent on "shutdown-prompt": a view, or null to close it. */
export interface ShutdownPromptMessage {
  id: number
  view: ShutdownView | null
}
const choices = new Set<string>(["wait", "force", "keep"])

/**
 * Shows an unfinished stop and collects the choice: in the App when it is
 * mounted, else in a native dialog. A prompt the App does not confirm within
 * `shownWithinMs` falls back to the native dialog.
 */
export class ShutdownPrompts<W extends PromptWindow> {
  private receivers = new WeakSet<object>()
  private pending = new Map<
    number,
    {
      contents: W["webContents"]
      signal: AbortSignal
      /** Current view; what the native dialog asks if the App never shows it. */
      view: ShutdownView
      finish(choice: ShutdownChoice | null): void
      shown(): void
    }
  >()
  private nextId = 0
  private nativeOpen = 0
  /** Prompts with nothing to choose that no App could show. */
  private unshown = 0
  constructor(
    private readonly native: (
      window: W,
      view: ShutdownView,
      signal: AbortSignal
    ) => Promise<ShutdownChoice | null>,
    private readonly shownWithinMs = 2000
  ) {}
  /** A prompt is up, so the window's close button is held. */
  get open() {
    return this.pending.size > 0 || this.nativeOpen > 0 || this.unshown > 0
  }
  /** A document that goes away takes its unanswered prompt with it. */
  receiver(contents: object, ready: boolean) {
    if (ready) {
      this.receivers.add(contents)
      return
    }
    this.receivers.delete(contents)
    for (const [, prompt] of [...this.pending])
      if (prompt.contents === contents) prompt.finish(null)
  }
  /** Ignores ids or senders that do not match. */
  shown(contents: object, id: unknown) {
    const prompt = typeof id === "number" ? this.pending.get(id) : undefined
    if (prompt?.contents === contents) prompt.shown()
  }
  /** Ignores ids or senders that do not match. */
  answer(contents: object, id: unknown, choice: unknown) {
    const prompt = typeof id === "number" ? this.pending.get(id) : undefined
    if (prompt?.contents !== contents) return
    if (typeof choice !== "string" || !choices.has(choice)) return
    prompt.finish(choice as ShutdownChoice)
  }
  /** Updates the App's prompt for `signal`. A native dialog keeps its text. */
  update(signal: AbortSignal, view: ShutdownView) {
    for (const [id, prompt] of this.pending) {
      if (prompt.signal !== signal) continue
      prompt.view = view
      try {
        prompt.contents.send("shutdown-prompt", { id, view })
      } catch {
        // The window is gone, and its prompt with it.
      }
    }
  }
  /** Resolves with the choice, or null once aborted or the App went away. */
  ask(
    window: W,
    view: ShutdownView,
    signal: AbortSignal
  ): Promise<ShutdownChoice | null> {
    if (signal.aborted || window.isDestroyed()) return Promise.resolve(null)
    window.show()
    window.focus()
    const contents = window.webContents
    const silent = shutdownPromptLines(view).buttons.length === 0
    if (!this.receivers.has(contents))
      return silent
        ? this.holdUnshown(signal)
        : this.askNatively(window, view, signal)
    const id = ++this.nextId
    return new Promise((resolve) => {
      const close = () => {
        try {
          contents.send("shutdown-prompt", { id, view: null })
        } catch {
          // The window is gone, and its prompt with it.
        }
      }
      const finish = (choice: ShutdownChoice | null) => {
        if (!this.pending.delete(id)) return
        clearTimeout(unseen)
        signal.removeEventListener("abort", aborted)
        resolve(choice)
      }
      const aborted = () => {
        close()
        finish(null)
      }
      const unseen = setTimeout(() => {
        const prompt = this.pending.get(id)
        if (!prompt) return
        if (silent) return aborted()
        this.pending.delete(id)
        signal.removeEventListener("abort", aborted)
        close()
        resolve(this.askNatively(window, prompt.view, signal))
      }, this.shownWithinMs)
      this.pending.set(id, {
        contents,
        signal,
        view,
        finish,
        shown: () => clearTimeout(unseen)
      })
      signal.addEventListener("abort", aborted, { once: true })
      try {
        contents.send("shutdown-prompt", { id, view })
      } catch {
        finish(null)
      }
    })
  }
  private askNatively(window: W, view: ShutdownView, signal: AbortSignal) {
    if (signal.aborted || window.isDestroyed()) return Promise.resolve(null)
    this.nativeOpen++
    return this.native(window, view, signal).finally(() => {
      this.nativeOpen--
    })
  }
  /** Holds the window's close button until `signal` aborts. */
  private holdUnshown(signal: AbortSignal) {
    if (signal.aborted) return Promise.resolve(null)
    this.unshown++
    return new Promise<null>((resolve) =>
      signal.addEventListener(
        "abort",
        () => {
          this.unshown--
          resolve(null)
        },
        { once: true }
      )
    )
  }
}

/**
 * English text for `app:_trn_shutdown_prompt.<key>`, used until the App sends
 * the translated keys ("shutdown-prompt-text").
 */
export const SHUTDOWN_PROMPT_ENGLISH = {
  title_quit_waiting: "Closing GDLauncher…",
  title_quit_blocked: "GDLauncher can't close yet",
  title_update_waiting: "Getting ready to install the update…",
  title_update_blocked: "The update can't be installed yet",
  title_restart_waiting: "Restarting GDLauncher…",
  title_restart_blocked: "GDLauncher can't restart yet",
  body_waiting:
    "GDLauncher is finishing what it was doing and carries on as soon as that is done.",
  body_unresolved: "Something GDLauncher was doing did not finish in time.",
  body_busy:
    "GDLauncher's background service is busy with another request and did not stop.",
  body_unreachable: "GDLauncher's background service is not responding.",
  body_exit:
    "GDLauncher's background service agreed to stop but has not closed yet.",
  body_stopping: "Stopping GDLauncher's background service…",
  blocker_game: "A game is still being prepared",
  blocker_server: "A local server is still stopping and saving its world",
  blocker_install: "A download or install is still running",
  blocker_deletion: "An instance or server is still being deleted",
  blocker_task:
    "A launcher task, such as an import, export, copy or scan, is still running",
  blocker_hook: "A Pre-Launch or Post-Exit Hook script is still running",
  blocker_unconfirmed:
    "A task or local server did not confirm that it finished, so GDLauncher can't tell when it will be done",
  deletion_warning:
    "Stopping now can leave an instance or server that is being deleted only partly deleted. Delete it again after GDLauncher starts.",
  hook_warning:
    "Stopping now can leave a Pre-Launch or Post-Exit Hook script, such as a backup, unfinished.",
  force_note:
    "Stopping now ends GDLauncher's background service right away. Downloads and installs that did not finish can be retried later. Servers that are still stopping will finish in the background.",
  servers_stopped:
    "Your local servers were asked to stop. If you keep GDLauncher open, start them again from the Library.",
  work_cancelled:
    "Downloads, installs, game launches and other tasks that were running were asked to stop. If you keep GDLauncher open, start again any that did not finish.",
  too_late_to_keep:
    "GDLauncher can no longer stay open: it is already finishing and carries on in a moment.",
  wait_hint_quit:
    "Wait hides this window. GDLauncher closes by itself once it is done.",
  wait: "Wait",
  try_again: "Try again",
  force_quit: "Quit now",
  force_update: "Install now",
  force_restart: "Restart now",
  force_reset: "Reset now",
  force_restore: "Restore now",
  keep_open: "Keep GDLauncher open"
} as const
export type ShutdownPromptKey = keyof typeof SHUTDOWN_PROMPT_ENGLISH
export type ShutdownPromptText = Partial<Record<ShutdownPromptKey, string>>
/** Keeps only known keys with text. */
export function shutdownPromptText(value: unknown): ShutdownPromptText {
  const text: ShutdownPromptText = {}
  if (!value || typeof value !== "object") return text
  for (const key of Object.keys(
    SHUTDOWN_PROMPT_ENGLISH
  ) as ShutdownPromptKey[]) {
    const line = (value as Record<string, unknown>)[key]
    if (typeof line === "string" && line.trim()) text[key] = line
  }
  return text
}
const blockerKeys = new Set([
  "game",
  "server",
  "install",
  "deletion",
  "hook",
  "task",
  "unconfirmed"
])
/** Cancelled as soon as a stop begins. Hooks are the user's scripts and finish. */
const cancelledKinds = new Set(["install", "game", "task"])
/**
 * Text keys for `view`, translated by the renderer or looked up by the native
 * dialog. One row per kind. A `stopping` prompt only says the core is ending.
 */
export function shutdownPromptLines(view: ShutdownView) {
  const titleAction =
    view.action === "quit" || view.action === "update" ? view.action : "restart"
  if (view.stage === "stopping")
    return {
      title: `title_${titleAction}_waiting` as ShutdownPromptKey,
      body: "body_stopping" as ShutdownPromptKey,
      rows: [] as ShutdownPromptKey[],
      notes: [] as ShutdownPromptKey[],
      buttons: [] as { key: ShutdownPromptKey; choice: ShutdownChoice }[]
    }
  const body: ShutdownPromptKey =
    view.stage === "waiting"
      ? "body_waiting"
      : view.reason === "unresolved" || view.reason === "slow"
        ? "body_unresolved"
        : view.reason === "busy"
          ? "body_busy"
          : view.reason === "exit"
            ? "body_exit"
            : "body_unreachable"
  const rows = [
    ...new Set(
      view.blockers.map(
        (blocker) =>
          `blocker_${blockerKeys.has(blocker.kind) ? blocker.kind : "task"}` as ShutdownPromptKey
      )
    )
  ]
  // Too late once the core is finishing, or when only its exit is unseen.
  const canKeep = !view.finishing && view.reason !== "exit"
  const notes: ShutdownPromptKey[] = [
    ...(view.finishing ? (["too_late_to_keep"] as const) : []),
    ...(view.blockers.some((blocker) => blocker.kind === "deletion")
      ? (["deletion_warning"] as const)
      : []),
    ...(view.blockers.some((blocker) => blocker.kind === "hook")
      ? (["hook_warning"] as const)
      : []),
    "force_note",
    // Keeping GDLauncher open does not restart cancelled work.
    ...(canKeep &&
    view.blockers.some((blocker) => cancelledKinds.has(blocker.kind))
      ? (["work_cancelled"] as const)
      : []),
    ...(view.serversStopped && canKeep ? (["servers_stopped"] as const) : []),
    ...(view.action === "quit" && view.stage === "waiting" && view.canWait
      ? (["wait_hint_quit"] as const)
      : [])
  ]
  const buttons: { key: ShutdownPromptKey; choice: ShutdownChoice }[] = [
    ...(view.canWait
      ? [
          {
            key: (view.stage === "waiting"
              ? "wait"
              : "try_again") as ShutdownPromptKey,
            choice: "wait" as const
          }
        ]
      : []),
    {
      key: `force_${view.action}` as ShutdownPromptKey,
      choice: "force"
    },
    ...(canKeep
      ? [{ key: "keep_open" as ShutdownPromptKey, choice: "keep" as const }]
      : [])
  ]
  return {
    title: `title_${titleAction}_${view.stage}` as ShutdownPromptKey,
    body,
    rows,
    notes,
    buttons
  }
}
/**
 * The native fallback dialog, with the text the App last sent (English until
 * then). Returns `showMessageBox` options and each button's choice.
 */
export function nativeShutdownDialog(
  view: ShutdownView,
  text: ShutdownPromptText = {}
) {
  const say = (key: ShutdownPromptKey) =>
    text[key] ?? SHUTDOWN_PROMPT_ENGLISH[key]
  const lines = shutdownPromptLines(view)
  const detail = [
    say(lines.body),
    lines.rows.map((row) => `• ${say(row)}`).join("\n"),
    ...lines.notes.map(say)
  ]
    .filter(Boolean)
    .join("\n\n")
  const choices = lines.buttons.map((button) => button.choice)
  // Escape keeps GDLauncher open, else waits; force only when it is the sole button.
  const cancelId = Math.max(
    choices.includes("keep")
      ? choices.indexOf("keep")
      : choices.indexOf("wait"),
    0
  )
  return {
    options: {
      type: view.stage === "blocked" ? ("warning" as const) : ("info" as const),
      title: say(lines.title),
      message: say(lines.title),
      detail,
      buttons: lines.buttons.map((button) => say(button.key)),
      defaultId: 0,
      cancelId,
      noLink: true
    },
    choices
  }
}
