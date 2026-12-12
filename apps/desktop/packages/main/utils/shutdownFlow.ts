import type {
  RuntimeBlocker,
  ShutdownBlockedReason,
  ShutdownStatus
} from "./coreShutdown"
import { ShutdownBlockedError } from "./coreShutdown"

export type ShutdownAction = "quit" | "update" | "restart" | "reset" | "restore"
/**
 * The user's answer to a pending quit, restart or update: `wait` keeps
 * waiting (or tries again), `force` ends the core now, `keep` cancels it.
 */
export type ShutdownChoice = "wait" | "force" | "keep"
export interface ShutdownView {
  action: ShutdownAction
  /** `blocked`: the attempt ended without stopping. `stopping`: being forced. */
  stage: "waiting" | "blocked" | "stopping"
  reason: ShutdownBlockedReason | null
  /** What is still running or did not finish, in the core's order. */
  blockers: RuntimeBlocker[]
  /**
   * Wait (`waiting`, a quit only) or Try again (`blocked`), unless a blocker
   * that waiting cannot clear is in the way.
   */
  canWait: boolean
  /** Keep was chosen too late: the core is already handing games over. */
  finishing: boolean
  /** Local servers were asked to stop and stay stopped if the user goes back. */
  serversStopped: boolean
}
export type ShutdownOutcome = "stopped" | "forced" | "kept"
/** The stop cannot be done from this launcher (e.g. a reset with a dev core). */
export class ShutdownNotPossibleError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "ShutdownNotPossibleError"
  }
}
export interface ShutdownFlowIO {
  /**
   * One attempt: asks the core to stop and resolves once it exits. `signal`
   * ends the wait early; the core keeps the request for the next attempt.
   */
  stop(
    signal: AbortSignal,
    onStatus: (status: ShutdownStatus) => void
  ): Promise<void>
  /** Gives the request back. `finishing`: the core can no longer go back. */
  cancel(): Promise<"released" | "finishing">
  /** Ends the core (SIGTERM, then SIGKILL) and resolves on its exit. */
  force(): Promise<void>
  /** Resolves with the choice, or null when aborted or left unanswered. */
  prompt(
    view: ShutdownView,
    signal: AbortSignal
  ): Promise<ShutdownChoice | null>
  /** Updates the prompt shown for `signal`. The native dialog may ignore it. */
  update?(view: ShutdownView, signal: AbortSignal): void
  /** Quit only: hides the window while the quit finishes. */
  hide?(): void
  log?(message: string, error?: unknown): void
}
interface Attempt {
  done: Promise<void>
  result?: { error?: unknown }
  abort(): void
}
const never = new AbortController().signal
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const pause = () => sleep(250)
/** Keeps an attempt that fails at once from spinning. */
const RETRY_PAUSE_MS = 1000
/**
 * An attempt shorter than this did not wait on anything: finishing work
 * holds an attempt for the core's 15 s budget, a server save up to 30 s.
 */
const QUICK_ATTEMPT_MS = 2000
/** Quick attempts in a row after which the stop asks instead of retrying. */
const QUICK_ATTEMPTS_TRIED = 3
/** Work whose end the core could not confirm: retrying only repeats it. */
const waitingCannotHelp = new Set<string>(["unconfirmed"])
const cannotSettleByWaiting = (blockers: RuntimeBlocker[]) =>
  blockers.some((blocker) => waitingCannotHelp.has(blocker.kind))
/** The attempt ended only because something is still finishing. */
function waitable(error: unknown) {
  return (
    error instanceof ShutdownBlockedError &&
    (error.reason === "unresolved" || error.reason === "slow") &&
    !cannotSettleByWaiting(error.blockers)
  )
}
/** One row per kind, so names do not count. */
function shownAs(view: ShutdownView) {
  return JSON.stringify({
    ...view,
    blockers: [...new Set(view.blockers.map((blocker) => blocker.kind))]
  })
}

/**
 * Runs a quit, restart or update to its end. After `promptAfterMs` it shows
 * the `waiting` prompt (still running) or the `blocked` prompt (ended without
 * stopping). After Wait or Try again, attempts that end only because work is
 * still finishing are retried under the same request without asking.
 * Keep GDLauncher open always gives the request back.
 */
export class ShutdownFlow {
  private wake?: () => void
  private finishing = false
  private latest: Pick<ShutdownStatus, "blockers" | "serversStopped"> = {
    blockers: [],
    serversStopped: false
  }
  private quickAttempts = 0
  private changed?: () => void
  constructor(
    readonly action: ShutdownAction,
    private readonly io: ShutdownFlowIO,
    private readonly promptAfterMs = 3000
  ) {}
  reveal() {
    this.wake?.()
  }
  /** Pause before retrying. Returns true if reveal() cut it short. */
  private async pauseBeforeRetry(): Promise<boolean> {
    let revealed = false
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, RETRY_PAUSE_MS)
      this.wake = () => {
        revealed = true
        clearTimeout(timer)
        resolve()
      }
    })
    this.wake = undefined
    return revealed
  }
  private start(): Attempt {
    this.latest = { blockers: [], serversStopped: this.latest.serversStopped }
    const controller = new AbortController()
    const attempt: Attempt = {
      abort: () => controller.abort(),
      done: Promise.resolve()
    }
    const started = Date.now()
    attempt.done = this.io
      .stop(controller.signal, (status) => {
        this.latest = status
        this.changed?.()
      })
      .then(
        () => {
          attempt.result = {}
        },
        (error) => {
          attempt.result = { error }
          this.quickAttempts =
            Date.now() - started < QUICK_ATTEMPT_MS ? this.quickAttempts + 1 : 0
          if (error instanceof ShutdownBlockedError && error.blockers.length)
            this.latest = {
              blockers: error.blockers,
              serversStopped: error.serversStopped
            }
          if (
            error instanceof ShutdownBlockedError &&
            error.reason === "unresolved"
          )
            this.finishing = false
          this.changed?.()
        }
      )
    return attempt
  }
  /** Retry without asking, unless attempts keep failing at once. */
  private retryable(error: unknown) {
    return waitable(error) && this.quickAttempts < QUICK_ATTEMPTS_TRIED
  }
  /** Resolves once the attempt ended, `promptAt` came or reveal() was called. */
  private async quiet(attempt: Attempt, promptAt: number | undefined) {
    let timer: ReturnType<typeof setTimeout> | undefined
    const woken = new Promise<void>((resolve) => {
      this.wake = resolve
      if (promptAt !== undefined)
        timer = setTimeout(resolve, Math.max(0, promptAt - Date.now()))
    })
    await Promise.race([attempt.done, woken])
    clearTimeout(timer)
    this.wake = undefined
  }
  private view(stage: ShutdownView["stage"], error?: unknown): ShutdownView {
    const reason =
      stage !== "blocked"
        ? null
        : error instanceof ShutdownBlockedError
          ? error.reason
          : "unreachable"
    const blockers = stage === "stopping" ? [] : this.latest.blockers
    return {
      action: this.action,
      stage,
      reason,
      blockers,
      canWait:
        stage !== "stopping" &&
        // The waiting prompt is the wait itself unless the window can hide.
        (stage === "blocked" || this.io.hide !== undefined) &&
        !cannotSettleByWaiting(blockers),
      finishing: this.finishing,
      serversStopped: this.latest.serversStopped
    }
  }
  /**
   * True once the core gave the request back, or did not answer twice (the
   * next attempt joins it). False when the core is already finishing.
   */
  private async keep(): Promise<boolean> {
    for (let tries = 1; ; tries++) {
      try {
        if ((await this.io.cancel()) === "released") return true
        this.finishing = true
        return false
      } catch (error) {
        this.io.log?.("Could not hand the shutdown request back", error)
        if (tries === 2) return true
      }
    }
  }
  /**
   * A quit hides its window at once. Anything else shows "stopping" until
   * the core exits: on macOS and Linux the core refuses SIGTERM while the
   * request is pending, so that waits for SIGKILL.
   */
  private async forceNow(): Promise<"forced"> {
    if (this.io.hide) {
      this.io.hide()
      await this.io.force()
      return "forced"
    }
    const stopping = new AbortController()
    const shown = this.io
      .prompt(this.view("stopping"), stopping.signal)
      .catch(() => null)
    try {
      await this.io.force()
    } finally {
      stopping.abort()
      await shown
    }
    return "forced"
  }
  async run(): Promise<ShutdownOutcome> {
    let attempt = this.start()
    // undefined: runs unseen until reveal().
    let promptAt: number | undefined = Date.now() + this.promptAfterMs
    let waiting = false
    for (;;) {
      if (!attempt.result) await this.quiet(attempt, promptAt)
      const ended = attempt.result
      if (ended?.error instanceof ShutdownNotPossibleError) throw ended.error
      if (ended && !("error" in ended)) return "stopped"
      if (ended && waiting && this.retryable(ended.error)) {
        // `promptAt` holds across retries, so fast failures never delay it.
        if (await this.pauseBeforeRetry()) promptAt = Date.now()
        attempt = this.start()
        continue
      }
      if (!ended) {
        // Still running: the prompt follows what it waits for and closes by
        // itself once the stop finished or failed for good.
        const prompt = new AbortController()
        const first = this.view("waiting")
        let shown = shownAs(first)
        const answer = this.io.prompt(first, prompt.signal)
        this.changed = () => {
          const view = this.view("waiting")
          if (shownAs(view) === shown) return
          shown = shownAs(view)
          this.io.update?.(view, prompt.signal)
        }
        let choice: ShutdownChoice | null | undefined
        try {
          for (;;) {
            choice = await Promise.race([
              answer,
              attempt.done.then(() => undefined)
            ])
            if (choice !== undefined || !this.retryable(attempt.result?.error))
              break
            await sleep(RETRY_PAUSE_MS)
            attempt = this.start()
          }
        } finally {
          this.changed = undefined
        }
        if (choice === undefined) {
          prompt.abort()
          await answer.catch(() => null)
          promptAt = Date.now()
          continue
        }
        if (choice === null) {
          // Left unanswered: ask again.
          await pause()
          promptAt = Date.now()
          continue
        }
        if (choice === "wait") {
          // Only a quit offers Wait: the window hides until it is done.
          waiting = true
          this.quickAttempts = 0
          this.io.hide?.()
          promptAt = this.io.hide ? undefined : Date.now() + this.promptAfterMs
          continue
        }
        attempt.abort()
        if (choice === "force") return this.forceNow()
        await attempt.done
        if (attempt.result && !("error" in attempt.result)) return "stopped"
        if (await this.keep()) return "kept"
        // Too late to go back: say so at once.
        attempt = this.start()
        promptAt = Date.now()
        continue
      }
      const choice = await this.io.prompt(
        this.view("blocked", ended.error),
        never
      )
      if (choice === null) {
        await pause()
        continue
      }
      if (choice === "force") return this.forceNow()
      if (choice === "wait") {
        waiting = true
        this.quickAttempts = 0
        this.io.hide?.()
        attempt = this.start()
        // A quit retries unseen. Anything else shows the prompt again
        // promptAfterMs after the click.
        promptAt = this.io.hide ? undefined : Date.now() + this.promptAfterMs
        continue
      }
      if (await this.keep()) return "kept"
      attempt = this.start()
      promptAt = Date.now()
    }
  }
}
