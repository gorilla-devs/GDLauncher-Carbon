export interface LauncherWindow {
  isDestroyed(): boolean
  close(): void
  destroy(): void
  hide(): void
  minimize(): void
  show(): void
  focus(): void
  webContents: { send(channel: string, ...args: unknown[]): void }
}
type Action =
  | "closeWindow"
  | "hideWindow"
  | "minimizeWindow"
  | "moveToSecondMonitor"
  | "none"
  | "quitApp"
interface GameSession<W> {
  window: W | null
  action: Action
  closeState?: "pending" | "closed" | "canceled"
  exited?: boolean
}
/** The core's `_SHUTDOWN_STOPS_` record: what a quit would stop. */
export interface ShutdownStops {
  servers: boolean
  installs: boolean
}
/** Sent with "showAppCloseWarning". */
export interface CloseReasons extends ShutdownStops {
  game: boolean
}
/** Snapshots never apply launch actions, so adopted games keep theirs. */
export class LauncherLifecycle<W extends LauncherWindow> {
  private restoreMonitor?: () => void
  private revision = -1
  private stopsRevision = -1
  private stopped: ShutdownStops = { servers: false, installs: false }
  private coreSession = ""
  private coreEnded = false
  private running = new Set<number>()
  private sessions = new Map<string, GameSession<W>>()
  private closeIntent: W | null = null
  private closeEvent: { defaultPrevented?: boolean } | null = null
  private quitting = false
  /**
   * A quit is under way with its window hidden. Unlike `quitting`, the close
   * warning and hide-on-close still apply, as the quit may be given up.
   */
  private quitPending = false
  /** Renderers whose App has mounted the close-warning listener. */
  private warningReceivers = new WeakSet<object>()
  constructor(
    private readonly io: {
      current(): W | null
      moveToSecondMonitor?(window: W): (() => void) | undefined
      clear(window: W): void
      create(): unknown
      quit(): void
    }
  ) {}
  beginCore(session = "") {
    this.restoreMonitor = undefined
    this.coreSession = session
    this.coreEnded = false
    this.revision = -1
    this.running.clear()
    this.sessions.clear()
    this.stopsRevision = -1
    this.stopped = { servers: false, installs: false }
  }
  /**
   * The core exited, so nothing it reported may keep the close warning armed
   * or the launcher alive. Returns whether its Close Window games kept the
   * launcher from quitting: 'window-all-closed' does not run again, so the
   * caller decides (after checking no window is open). A window hidden for a
   * Hide Window game is shown again, unless GDLauncher is `leaving`.
   */
  endCore(session = this.coreSession, leaving = false): boolean {
    if (session !== this.coreSession) return false
    const keptAlive = this.keepAliveWithoutWindows()
    const current = this.io.current()
    if (
      !leaving &&
      !this.quitting &&
      !this.quitPending &&
      current &&
      !current.isDestroyed() &&
      [...this.sessions.values()].some(
        (game) => game.action === "hideWindow" && game.window === current
      )
    ) {
      current.show()
      current.focus()
    }
    if (!leaving && !this.quitting && !this.quitPending) this.restoreMonitor?.()
    this.restoreMonitor = undefined
    this.coreEnded = true
    this.revision = -1
    this.running.clear()
    this.sessions.clear()
    this.stopsRevision = -1
    this.stopped = { servers: false, installs: false }
    return keptAlive
  }
  get gameRunning() {
    return this.running.size > 0
  }
  get stops(): ShutdownStops {
    return { ...this.stopped }
  }
  shutdownStops(payload: string, session = this.coreSession) {
    if (session !== this.coreSession || this.coreEnded) return
    try {
      const value = JSON.parse(payload)
      if (
        !Number.isSafeInteger(value.revision) ||
        value.revision <= this.stopsRevision ||
        typeof value.servers !== "boolean" ||
        typeof value.installs !== "boolean"
      )
        return
      this.stopsRevision = value.revision
      this.stopped = { servers: value.servers, installs: value.installs }
    } catch {
      /* A malformed record changes nothing. */
    }
  }
  snapshot(payload: string, session = this.coreSession) {
    if (session !== this.coreSession || this.coreEnded) return
    try {
      const value = JSON.parse(payload)
      if (
        !Number.isSafeInteger(value.revision) ||
        value.revision <= this.revision ||
        !Array.isArray(value.instances) ||
        value.instances.some((id: unknown) => !Number.isSafeInteger(id))
      )
        return
      this.revision = value.revision
      this.running = new Set(value.instances)
    } catch {
      /* A malformed notification changes nothing. */
    }
  }
  event(payload: string, session = this.coreSession) {
    if (session !== this.coreSession || this.coreEnded) return
    const [event, id, task, action] = payload.split("|")
    if (
      !/^\d+$/.test(id ?? "") ||
      !/^\d+$/.test(task ?? "") ||
      ![
        "closeWindow",
        "hideWindow",
        "minimizeWindow",
        "moveToSecondMonitor",
        "none",
        "quitApp"
      ].includes(action)
    )
      return
    const key = `${id}|${task}`
    if (event === "GAME_LAUNCHED") {
      if (this.sessions.has(key)) return
      const window = this.io.current()
      const owned: GameSession<W> = { window, action: action as Action }
      this.sessions.set(key, owned)
      if (action === "quitApp") {
        this.confirmQuit()
        return
      }
      if (!window || window.isDestroyed()) return
      if (action === "moveToSecondMonitor" && this.sessions.size === 1) {
        this.restoreMonitor = this.io.moveToSecondMonitor?.(window)
      } else if (action === "closeWindow") {
        this.closeIntent = window
        owned.closeState = "pending"
        this.closeEvent = null
        try {
          window.close()
        } finally {
          if (
            (this.closeEvent as { defaultPrevented?: boolean } | null)
              ?.defaultPrevented
          )
            this.cancelLaunchClose(window)
          this.closeIntent = null
          this.closeEvent = null
        }
      } else if (action === "hideWindow") window.hide()
      else if (action === "minimizeWindow") window.minimize()
    } else if (event === "GAME_CLOSED") {
      const session = this.sessions.get(key)
      if (!session) return
      session.exited = true
      // Closure and exit can arrive in either order: wait for the close to settle.
      if (session.closeState === "pending") return
      this.sessions.delete(key)
      if (!this.sessions.size && this.restoreMonitor) {
        const restore = this.restoreMonitor
        this.restoreMonitor = undefined
        if (!this.quitting && !this.quitPending) restore()
      }
      // During a quit a game's exit does not bring the window back.
      if (this.quitting || this.quitPending) return
      if (session.action === "closeWindow") {
        if (session.closeState === "canceled") return
        const current = this.io.current()
        if (!current || current.isDestroyed()) this.io.create()
      } else if (
        session.action === "hideWindow" ||
        session.action === "minimizeWindow"
      ) {
        const current = this.io.current()
        if (current === session.window && !current?.isDestroyed()) {
          current?.show()
          current?.focus()
        } else if (!current || current.isDestroyed()) this.io.create()
      }
    }
  }
  /**
   * Holds the close for the warning while a game runs, or while closing the
   * last window would quit and stop a local server or cancel an install.
   */
  close(
    window: W,
    event: { preventDefault(): void; defaultPrevented?: boolean },
    warning: boolean,
    otherWindows = 0
  ) {
    if (this.closeIntent === window) {
      this.closeEvent = event
      return
    }
    if (this.quitting || !warning) return
    const quits = otherWindows === 0 && !this.keepAliveWithoutWindows()
    const reasons: CloseReasons = {
      game: this.gameRunning,
      servers: quits && this.stopped.servers,
      installs: quits && this.stopped.installs
    }
    if (!reasons.game && !reasons.servers && !reasons.installs) return
    // Only a mounted App can show the warning. Before that (intro, startup
    // error screen) holding the close would make X do nothing.
    const contents = window.webContents
    if (!this.warningReceivers.has(contents)) return
    event.preventDefault()
    contents.send("showAppCloseWarning", reasons)
  }
  /**
   * Whether a close that went ahead would quit GDLauncher. The caller then
   * hides the window instead, so a quit that cannot finish has a window to
   * explain why and to come back to.
   */
  quitsOnClose(
    window: W,
    event: { defaultPrevented?: boolean },
    otherWindows: number
  ) {
    return (
      !event.defaultPrevented &&
      this.closeIntent !== window &&
      !this.quitting &&
      otherWindows === 0 &&
      !this.keepAliveWithoutWindows()
    )
  }
  /**
   * Keyed by WebContents: a reload or crash withdraws the old App's flag and
   * the new App sets its own once mounted.
   */
  warningReceiver(contents: object, ready: boolean) {
    if (ready) this.warningReceivers.add(contents)
    else this.warningReceivers.delete(contents)
  }
  closed(window: W) {
    const wasCurrent = this.io.current() === window
    this.io.clear(window)
    let reopen = false,
      launchClose = false
    for (const [key, session] of this.sessions) {
      if (session.window !== window || session.closeState !== "pending")
        continue
      launchClose = true
      session.closeState = "closed"
      if (session.exited) {
        this.sessions.delete(key)
        reopen = true
      }
    }
    // Closing the window shown while a Close Window game ran closes the
    // launcher: those games no longer reopen it when they exit.
    if (wasCurrent && !launchClose)
      for (const [key, session] of this.sessions)
        if (session.closeState === "closed") this.sessions.delete(key)
    const current = this.io.current()
    if (
      reopen &&
      !this.quitting &&
      !this.quitPending &&
      (!current || current.isDestroyed())
    )
      this.io.create()
  }
  cancelLaunchClose(window: W) {
    for (const [key, session] of this.sessions) {
      if (session.window !== window || session.closeState !== "pending")
        continue
      session.closeState = "canceled"
      if (session.exited) this.sessions.delete(key)
    }
  }
  keepAliveWithoutWindows() {
    return (
      !this.quitting &&
      [...this.sessions.values()].some(
        (session) =>
          session.closeState === "pending" || session.closeState === "closed"
      )
    )
  }
  confirmQuit() {
    if (this.quitting) return
    this.quitting = true
    this.io.quit()
  }
  quitStarted() {
    this.quitPending = true
  }
  quitFailed() {
    this.quitting = false
    this.quitPending = false
  }
  approveQuit() {
    this.quitting = true
  }
}
/**
 * GDLauncher's own windows and any other visible window. ow-electron's hidden
 * 1x1 windows (Overwolf consent, the Windows package manager) do not count:
 * they must not keep a close from quitting.
 */
export function userWindows<
  W extends { isDestroyed(): boolean; isVisible(): boolean }
>(windows: readonly W[], own: W | null): W[] {
  return windows.filter(
    (window) => !window.isDestroyed() && (window === own || window.isVisible())
  )
}
/**
 * Body of the main window's 'closed' listener. Electron marks the window
 * destroyed before 'closed', so its getters throw: use only its identity and
 * the `contents` captured at creation. State is released only when it is the
 * current window, so a replacement keeps its own.
 */
export function mainWindowClosed<W, C>(
  window: W,
  contents: C,
  io: {
    current(): W | null
    release(): void
    lifecycle: { closed(window: W): void }
    protocol: { close(contents: C): void }
  }
) {
  const current = io.current()
  if (!current || current === window) io.release()
  try {
    io.lifecycle.closed(window)
  } finally {
    // A no-op when a reopened window already rebound the queue.
    io.protocol.close(contents)
  }
}
