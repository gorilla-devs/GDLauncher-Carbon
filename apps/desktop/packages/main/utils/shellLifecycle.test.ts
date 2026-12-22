import { describe, it, expect } from "vitest"
import fs from "node:fs/promises"
import path from "node:path"
import { createHash } from "node:crypto"
import os from "node:os"
import {
  createCoreOutput,
  MAX_CORE_RECORD,
  MAX_STARTUP_CAPTURE,
  type CoreStartup,
  type CoreLog
} from "./coreOutput"
import {
  LauncherLifecycle,
  mainWindowClosed,
  userWindows
} from "./windowLifecycle"
import { ProtocolQueue, type ProtocolDelivery } from "./protocolQueue"
import { subscribeProtocol } from "../../preload/protocolBridge"
import { subscribeCloseWarning } from "../../preload/closeWarningBridge"
import { acceptProtocolUrl } from "../../mainWindow/src/utils/protocolAction"
import {
  DatabaseRefusal,
  recoverInterruptedRestore,
  restoreDatabaseSnapshot,
  assertDatabaseRestoreReady,
  assertDatabaseRestoreReadySync
} from "./databaseRestore"
import { restoreSnapshotClick } from "../../preload/restoreButton"
import { restartClick } from "../../preload/restartButton"

function output() {
  const logs: CoreLog[] = [],
    results: CoreStartup[] = [],
    records: string[] = []
  const core = createCoreOutput({
    log: (row) => logs.push(row),
    settle: (value) => results.push(value),
    record: (row) => records.push(row),
    progress: () => {}
  })
  return { core, logs, results, records }
}
describe("complete core records", () => {
  it("preserves readiness and structured identity across every UTF8 byte split", () => {
    const ready = "_STATUS_:READY|1234|fixture-token\r\n"
    const identity =
      '_GDL_ACCOUNT_EMAIL_:{"session":"fixture","revision":1,"selected":"fixture","email":"café@example.invalid"}\r\n'
    for (const record of [ready, identity]) {
      const bytes = Buffer.from(record)
      for (let split = 0; split <= bytes.length; split++) {
        const value = output()
        value.core.push(bytes.subarray(0, split))
        value.core.push(bytes.subarray(split))
        if (record === ready) {
          expect(value.results).toHaveLength(1)
          expect(value.results[0]).toMatchObject({
            type: "success",
            result: { port: 1234, apiToken: "fixture-token" }
          })
          expect(JSON.stringify(value.results[0].logs)).not.toContain(
            "fixture-token"
          )
        } else expect(value.records).toEqual([identity.trimEnd()])
        expect(JSON.stringify(value.logs)).not.toContain("fixture-token")
        expect(JSON.stringify(value.logs)).not.toContain("café@example.invalid")
      }
    }
  })
  it("accepts CR/LF/CRLF once, byte chunks and empty identity payload; retains Windows snapshot colons", () => {
    const value = output()
    const text =
      '_GDL_ACCOUNT_EMAIL_:{"email":null}\r_STATUS_:READY|1234|fixture-token\nplain café\r\n'
    for (const byte of Buffer.from(text)) value.core.push(Buffer.from([byte]))
    expect(value.records).toEqual([
      '_GDL_ACCOUNT_EMAIL_:{"email":null}',
      "plain café"
    ])
    expect(value.results).toHaveLength(1)
    const fatal = output()
    fatal.core.push(
      Buffer.from(
        "_STATUS_:DB_DOWNGRADE_FAILED|C:\\fixture\\gdl_conf.backup-stable.db|1763942400000\n"
      )
    )
    expect(fatal.results[0]).toMatchObject({
      type: "error",
      backup: {
        path: "C:\\fixture\\gdl_conf.backup-stable.db",
        takenAt: 1763942400000
      }
    })
  })
  it("EOF and overflowing records never dispatch sensitive fragments or readiness", () => {
    const value = output()
    value.core.push(Buffer.from("_STATUS_:READY|1234|fixture-token"))
    value.core.end()
    expect(value.results).toHaveLength(0)
    expect(JSON.stringify(value.logs)).not.toContain("fixture-token")
    const overflow = output()
    overflow.core.push(
      Buffer.from("_GDL_ACCOUNT_EMAIL_:" + "x".repeat(MAX_CORE_RECORD + 10))
    )
    overflow.core.push(
      Buffer.from("sensitive-tail\n_STATUS_:READY|1234|safe-token\n")
    )
    expect(overflow.records).toHaveLength(0)
    expect(overflow.results).toHaveLength(1)
    expect(JSON.stringify(overflow.logs)).not.toContain("sensitive-tail")
    expect(overflow.logs[0].message).toContain("discarded")
  })
  it("bounds startup capture and settles once on timeout/fatal while later identity still dispatches", () => {
    const value = output()
    for (let i = 0; i < 30; i++)
      value.core.push(Buffer.from("x".repeat(60000) + "\n"))
    value.core.fail("timeout")
    const frozen = JSON.stringify(value.results)
    value.core.push(
      Buffer.from(
        '_STATUS_:READY|1234|fixture-token\n_GDL_ACCOUNT_EMAIL_:{"email":null}\n'
      )
    )
    value.core.stderr("late")
    value.core.fail("late failure")
    expect(value.results).toHaveLength(1)
    expect(JSON.stringify(value.results)).toBe(frozen)
    expect(
      value.results[0].logs.reduce((n, l) => n + l.message.length, 0)
    ).toBeLessThan(MAX_STARTUP_CAPTURE + 100)
    expect(value.records.at(-1)).toContain("_GDL_ACCOUNT_EMAIL_")
  })
})
/** Behaves like an Electron 39 BrowserWindow: a window is marked destroyed
 *  before 'closed' fires, after which its getters (`webContents` included)
 *  and methods throw "Object has been destroyed" and `destroy()` does
 *  nothing. With `deferClosed`, an accepted close only destroys the window
 *  when the test calls `finishClose()`, as Electron does a turn later. */
class FakeWindow {
  destroyed = false
  warnings = 0
  hidden = false
  shown = 0
  focused = 0
  deferClosed = false
  private closeAccepted = false
  closed: () => void = () => {}
  closing: (e: { preventDefault(): void }) => void = () => {}
  /** What each close warning was sent with. */
  reasons: unknown[] = []
  readonly contents = {
    send: (_channel: string, reasons?: unknown) => {
      this.warnings++
      this.reasons.push(reasons)
    }
  }
  private live() {
    if (this.destroyed) throw new TypeError("Object has been destroyed")
  }
  get webContents() {
    this.live()
    return this.contents
  }
  isDestroyed() {
    return this.destroyed
  }
  close() {
    this.live()
    let cancel = false
    this.closing({
      preventDefault: () => {
        cancel = true
      },
      get defaultPrevented() {
        return cancel
      }
    } as any)
    if (cancel) return
    if (this.deferClosed) this.closeAccepted = true
    else this.destroy()
  }
  finishClose() {
    if (!this.closeAccepted) throw Error("no accepted close is pending")
    this.closeAccepted = false
    this.destroy()
  }
  destroy() {
    if (this.destroyed) return
    this.destroyed = true
    this.closed()
  }
  hide() {
    this.live()
    this.hidden = true
  }
  minimize() {
    this.live()
    this.hidden = true
  }
  show() {
    this.live()
    this.shown++
  }
  focus() {
    this.live()
    this.focused++
  }
}
/** Windows wired the way main/index.ts wires them: the 'closed' listener is
 *  the real `mainWindowClosed` with the WebContents captured at creation,
 *  and the protocol queue is bound to each new window. By default each
 *  window's App has mounted and acknowledged the close warning, and the
 *  warning is enabled. */
function windows(
  options: {
    moveToSecondMonitor?: (window: FakeWindow) => () => void
    app?: boolean
    deferClosed?: boolean
    warning?: boolean
    otherWindows?: number
  } = {}
) {
  let current: FakeWindow | null = null,
    creates = 0,
    quits = 0,
    released = 0
  const deliveries: { sender: object; url: string }[] = []
  const queue = new ProtocolQueue<object>((sender, delivery) =>
    deliveries.push({ sender, url: delivery.url })
  )
  const lifecycle = new LauncherLifecycle<FakeWindow>({
    current: () => current,
    moveToSecondMonitor: options.moveToSecondMonitor,
    clear: (w) => {
      if (current === w) current = null
    },
    create: () => make(),
    quit: () => {
      quits++
    }
  })
  function make() {
    creates++
    const w = new FakeWindow()
    w.deferClosed = options.deferClosed ?? false
    current = w
    const contents = w.webContents
    queue.bind(contents)
    if (options.app ?? true) lifecycle.warningReceiver(contents, true)
    w.closing = (e) =>
      lifecycle.close(w, e, options.warning ?? true, options.otherWindows ?? 0)
    w.closed = () =>
      mainWindowClosed(w, contents, {
        current: () => current,
        release: () => {
          released++
        },
        lifecycle,
        protocol: queue
      })
    return w
  }
  return {
    lifecycle,
    queue,
    deliveries,
    make,
    get current() {
      return current
    },
    get creates() {
      return creates
    },
    get quits() {
      return quits
    },
    get released() {
      return released
    }
  }
}
describe("window and keyed game ownership", () => {
  it("moves once and restores only when the last launched game exits", () => {
    const events: string[] = []
    const value = windows({
      moveToSecondMonitor: () => {
        events.push("move")
        return () => events.push("restore")
      }
    })
    value.make()
    value.lifecycle.event("GAME_LAUNCHED|1|7|moveToSecondMonitor")
    value.lifecycle.event("GAME_LAUNCHED|2|8|moveToSecondMonitor")
    value.lifecycle.event("GAME_CLOSED|1|7|moveToSecondMonitor")
    expect(events).toEqual(["move"])
    value.lifecycle.event("GAME_CLOSED|2|8|moveToSecondMonitor")
    value.lifecycle.event("GAME_CLOSED|2|8|moveToSecondMonitor")
    expect(events).toEqual(["move", "restore"])
  })

  it("restores a moved window when its core stops unexpectedly", () => {
    let restored = false
    const value = windows({
      moveToSecondMonitor: () => () => {
        restored = true
      }
    })
    value.make()
    value.lifecycle.event("GAME_LAUNCHED|1|7|moveToSecondMonitor")
    value.lifecycle.endCore()
    expect(restored).toBe(true)
  })

  it("launch-close bypasses only its warning and remains alive until matching owned exit", () => {
    const value = windows(),
      w = value.make()
    value.lifecycle.snapshot('{"revision":1,"instances":[1]}')
    value.lifecycle.event("GAME_LAUNCHED|1|7|closeWindow")
    expect(w.destroyed).toBe(true)
    expect(w.warnings).toBe(0)
    expect(value.current).toBeNull()
    expect(value.lifecycle.keepAliveWithoutWindows()).toBe(true)
    value.lifecycle.event("GAME_CLOSED|99|9|closeWindow")
    expect(value.creates).toBe(1)
    value.lifecycle.event("GAME_CLOSED|1|7|closeWindow")
    expect(value.creates).toBe(2)
    value.lifecycle.event("GAME_CLOSED|1|7|closeWindow")
    expect(value.creates).toBe(2)
  })
  it("ordinary cancellation retains handle; accepted close clears after closed; old callbacks retain replacement", () => {
    const value = windows(),
      w = value.make()
    value.lifecycle.snapshot('{"revision":1,"instances":[1]}')
    w.close()
    expect(value.current).toBe(w)
    expect(w.destroyed).toBe(false)
    expect(w.warnings).toBe(1)
    const replacement = value.make()
    w.destroy()
    expect(value.current).toBe(replacement)
    value.lifecycle.close(
      replacement,
      {
        preventDefault() {
          throw Error("warning false must accept")
        }
      },
      false
    )
    value.lifecycle.snapshot('{"revision":2,"instances":[]}')
    replacement.close()
    expect(value.current).toBeNull()
  })
  it("two owned games, duplicates, stale revision, adopted release and initial empty maintain aggregate", () => {
    const value = windows(),
      w = value.make()
    value.lifecycle.snapshot('{"revision":0,"instances":[]}')
    expect(value.lifecycle.gameRunning).toBe(false)
    value.lifecycle.snapshot('{"revision":1,"instances":[1]}')
    value.lifecycle.event("GAME_LAUNCHED|1|1|none")
    value.lifecycle.snapshot('{"revision":2,"instances":[1,2]}')
    value.lifecycle.event("GAME_LAUNCHED|2|2|none")
    value.lifecycle.snapshot('{"revision":3,"instances":[2]}')
    value.lifecycle.event("GAME_CLOSED|1|1|none")
    value.lifecycle.event("GAME_CLOSED|9|9|closeWindow")
    value.lifecycle.snapshot('{"revision":2,"instances":[]}')
    w.close()
    expect(w.warnings).toBe(1)
    expect(value.lifecycle.gameRunning).toBe(true)
    value.lifecycle.snapshot('{"revision":4,"instances":[]}')
    expect(value.lifecycle.gameRunning).toBe(false)
    value.lifecycle.beginCore()
    value.lifecycle.snapshot('{"revision":1,"instances":[88]}')
    expect(value.lifecycle.gameRunning).toBe(true)
    expect(value.creates).toBe(1)
    value.lifecycle.snapshot('{"revision":2,"instances":[]}')
    expect(value.lifecycle.gameRunning).toBe(false)
  })
  it("confirmed quit ignores game warning and suppresses reopening", () => {
    const value = windows()
    const w = value.make()
    value.lifecycle.snapshot('{"revision":1,"instances":[1]}')
    value.lifecycle.event("GAME_LAUNCHED|1|1|closeWindow")
    value.lifecycle.confirmQuit()
    value.lifecycle.event("GAME_CLOSED|1|1|closeWindow")
    expect(value.quits).toBe(1)
    expect(value.lifecycle.keepAliveWithoutWindows()).toBe(false)
    expect(value.creates).toBe(1)
    expect(w.destroyed).toBe(true)
  })
})
describe("Last window close quits with the window kept", () => {
  const event = (prevented = false) => ({ defaultPrevented: prevented })
  it("closing the last window quits, so it is hidden instead of destroyed", () => {
    const value = windows(),
      w = value.make()
    expect(value.lifecycle.quitsOnClose(w, event(), 0)).toBe(true)
  })
  it("a held close, another window, an approved quit or a Close Window game lets it close", () => {
    const value = windows(),
      w = value.make()
    expect(value.lifecycle.quitsOnClose(w, event(true), 0)).toBe(false)
    expect(value.lifecycle.quitsOnClose(w, event(), 1)).toBe(false)
    value.lifecycle.approveQuit()
    expect(value.lifecycle.quitsOnClose(w, event(), 0)).toBe(false)
    value.lifecycle.quitFailed()
    expect(value.lifecycle.quitsOnClose(w, event(), 0)).toBe(true)

    // The Close Window launch closes the window it was launched from...
    const launch = windows({ deferClosed: true }),
      l = launch.make()
    let during: boolean | undefined
    l.closing = (e) => {
      launch.lifecycle.close(l, e, true)
      const { defaultPrevented } = e as { defaultPrevented?: boolean }
      during = launch.lifecycle.quitsOnClose(l, { defaultPrevented }, 0)
    }
    launch.lifecycle.event("GAME_LAUNCHED|1|7|closeWindow")
    expect(during).toBe(false)
    l.finishClose()
    // ...and keeps the launcher running for its game without one.
    const shown = launch.make()
    expect(launch.lifecycle.keepAliveWithoutWindows()).toBe(true)
    expect(launch.lifecycle.quitsOnClose(shown, event(), 0)).toBe(false)
  })
})
describe("Windows that keep GDLauncher's window open", () => {
  const window = (visible: boolean, destroyed = false) => ({
    isVisible: () => visible,
    isDestroyed: () => destroyed
  })
  it("ignores ow-electron's hidden helper windows, so closing the launcher still hides it and quits", () => {
    const own = window(true),
      consent = window(false)
    // Electron lists the newest window first.
    const others = userWindows([consent, own], own).filter((w) => w !== own)
    expect(others).toEqual([])
    const value = windows(),
      w = value.make()
    expect(value.lifecycle.quitsOnClose(w, {}, others.length)).toBe(true)
  })
  it("counts the launcher's own window while it is hidden, and other windows the user can see", () => {
    const own = window(false),
      cmp = window(true),
      helper = window(false)
    expect(userWindows([helper, cmp, own], own)).toEqual([cmp, own])
    expect(userWindows([helper], null)).toEqual([])
    expect(userWindows([window(true, true), own], own)).toEqual([own])
  })
})
describe("Main window closed listener on destroyed windows", () => {
  it("an X close does not throw and clears the handle", () => {
    const value = windows(),
      w = value.make()
    expect(() => w.close()).not.toThrow()
    expect(w.destroyed).toBe(true)
    // The fake really behaves like Electron inside 'closed'.
    expect(() => w.webContents).toThrow("Object has been destroyed")
    expect(value.current).toBeNull()
    expect(value.released).toBe(1)
    expect(value.lifecycle.keepAliveWithoutWindows()).toBe(false)
    expect(value.creates).toBe(1)
  })
  it("a Close Window launch, then 'closed', then GAME_CLOSED reopens exactly one window", () => {
    const value = windows(),
      w = value.make()
    value.lifecycle.snapshot('{"revision":1,"instances":[1]}')
    expect(() =>
      value.lifecycle.event("GAME_LAUNCHED|1|7|closeWindow")
    ).not.toThrow()
    expect(w.destroyed).toBe(true)
    expect(w.warnings).toBe(0)
    expect(value.current).toBeNull()
    expect(value.lifecycle.keepAliveWithoutWindows()).toBe(true)
    value.lifecycle.snapshot('{"revision":2,"instances":[]}')
    value.lifecycle.event("GAME_CLOSED|1|7|closeWindow")
    expect(value.creates).toBe(2)
    const reopened = value.current!
    expect(reopened).not.toBe(w)
    expect(reopened.isDestroyed()).toBe(false)
    expect(value.lifecycle.keepAliveWithoutWindows()).toBe(false)
    value.lifecycle.event("GAME_CLOSED|1|7|closeWindow")
    expect(value.creates).toBe(2)
    expect(value.current).toBe(reopened)
  })
  it("GAME_CLOSED arriving before 'closed' still reopens exactly once", () => {
    const value = windows({ deferClosed: true }),
      w = value.make()
    value.lifecycle.snapshot('{"revision":1,"instances":[1]}')
    value.lifecycle.event("GAME_LAUNCHED|1|7|closeWindow")
    expect(w.destroyed).toBe(false)
    value.lifecycle.snapshot('{"revision":2,"instances":[]}')
    value.lifecycle.event("GAME_CLOSED|1|7|closeWindow")
    expect(value.creates).toBe(1)
    expect(() => w.finishClose()).not.toThrow()
    expect(value.creates).toBe(2)
    expect(value.current).not.toBe(w)
    expect(value.current!.isDestroyed()).toBe(false)
    expect(value.lifecycle.keepAliveWithoutWindows()).toBe(false)
    value.lifecycle.event("GAME_CLOSED|1|7|closeWindow")
    expect(value.creates).toBe(2)
  })
  it("a deep link queued while no window exists is delivered to the reopened window", () => {
    const value = windows(),
      w = value.make(),
      first = w.webContents
    value.queue.ready(first, "1", value.queue.session(first)!)
    value.lifecycle.snapshot('{"revision":1,"instances":[1]}')
    value.lifecycle.event("GAME_LAUNCHED|1|7|closeWindow")
    expect(value.current).toBeNull()
    value.queue.enqueue("gdlauncher://share/WHILECLOSED")
    expect(value.deliveries).toHaveLength(0)
    value.lifecycle.snapshot('{"revision":2,"instances":[]}')
    value.lifecycle.event("GAME_CLOSED|1|7|closeWindow")
    const reopened = value.current!.webContents
    // The closed window's renderer cannot claim the request.
    expect(value.queue.session(first)).toBeNull()
    value.queue.ready(first, "1", 1)
    expect(value.deliveries).toHaveLength(0)
    value.queue.ready(reopened, "1", value.queue.session(reopened)!)
    expect(value.deliveries).toEqual([
      { sender: reopened, url: "gdlauncher://share/WHILECLOSED" }
    ])
  })
  it("closing the window a relaunch showed during a Close Window game quits instead of reopening later", () => {
    for (const deferClosed of [false, true]) {
      // The close warning is turned off ('never show'), or App has not
      // mounted yet, so X closes the window straight away.
      const value = windows({ warning: false, deferClosed }),
        w = value.make()
      value.lifecycle.snapshot('{"revision":1,"instances":[1]}')
      value.lifecycle.event("GAME_LAUNCHED|1|7|closeWindow")
      if (deferClosed) w.finishClose()
      expect(w.destroyed).toBe(true)
      expect(value.lifecycle.keepAliveWithoutWindows()).toBe(true)
      // GDLauncher is started again mid-game ('second-instance').
      const shown = value.make()
      shown.close()
      if (deferClosed) {
        // Until 'closed' arrives the window still counts as open.
        expect(value.lifecycle.keepAliveWithoutWindows()).toBe(true)
        shown.finishClose()
      }
      expect(shown.destroyed).toBe(true)
      expect(value.current).toBeNull()
      // Nothing keeps the launcher alive, so 'window-all-closed' quits it,
      expect(value.lifecycle.keepAliveWithoutWindows()).toBe(false)
      // and the game exiting later opens nothing.
      value.lifecycle.snapshot('{"revision":2,"instances":[]}')
      value.lifecycle.event("GAME_CLOSED|1|7|closeWindow")
      expect(value.creates).toBe(2)
      expect(value.current).toBeNull()
    }
  })
  it("a Close Window launch from a relaunched window keeps the earlier game's reopen", () => {
    const value = windows(),
      w = value.make()
    value.lifecycle.snapshot('{"revision":1,"instances":[1]}')
    value.lifecycle.event("GAME_LAUNCHED|1|7|closeWindow")
    expect(w.destroyed).toBe(true)
    const shown = value.make()
    value.lifecycle.snapshot('{"revision":2,"instances":[1,2]}')
    value.lifecycle.event("GAME_LAUNCHED|2|8|closeWindow")
    expect(shown.destroyed).toBe(true)
    expect(shown.warnings).toBe(0)
    expect(value.lifecycle.keepAliveWithoutWindows()).toBe(true)
    value.lifecycle.snapshot('{"revision":3,"instances":[2]}')
    value.lifecycle.event("GAME_CLOSED|1|7|closeWindow")
    expect(value.creates).toBe(3)
    const reopened = value.current!
    expect(reopened.isDestroyed()).toBe(false)
    // The second game exiting reuses the window the first one reopened.
    value.lifecycle.snapshot('{"revision":4,"instances":[]}')
    value.lifecycle.event("GAME_CLOSED|2|8|closeWindow")
    expect(value.creates).toBe(3)
    expect(value.current).toBe(reopened)
    expect(value.lifecycle.keepAliveWithoutWindows()).toBe(false)
  })
  it("a replacement window that already exists keeps its own state when the old one closes", () => {
    const value = windows({ deferClosed: true }),
      w = value.make()
    w.close()
    const replacement = value.make()
    w.finishClose()
    expect(value.released).toBe(0)
    expect(value.current).toBe(replacement)
    // The queue stays bound to the replacement.
    const contents = replacement.webContents
    expect(value.queue.session(contents)).not.toBeNull()
  })
})
describe("Close warning needs a mounted App (adopted games)", () => {
  function app(value: ReturnType<typeof windows>, w: FakeWindow) {
    const listeners = new Set<() => void>(),
      contents = w.webContents
    let opened = 0
    const ipc = {
      on: (_: string, f: () => void) => {
        listeners.add(f)
      },
      removeListener: (_: string, f: () => void) => {
        listeners.delete(f)
      },
      send: (channel: string, ready: unknown) => {
        if (channel === "close-warning-receiver")
          value.lifecycle.warningReceiver(contents, ready === true)
      }
    }
    return {
      mount: () =>
        subscribeCloseWarning(ipc, () => {
          opened++
        }),
      listeners,
      get opened() {
        return opened
      }
    }
  }
  it("X during startup with an adopted game closes instead of doing nothing", () => {
    const value = windows({ app: false }),
      w = value.make()
    // The startup scan adopted a game from an earlier session before READY.
    value.lifecycle.snapshot('{"revision":1,"instances":[4]}')
    expect(value.lifecycle.gameRunning).toBe(true)
    w.close()
    expect(w.warnings).toBe(0)
    expect(w.destroyed).toBe(true)
    expect(value.current).toBeNull()
  })
  it("a mounted App holds the close for its warning", () => {
    const value = windows({ app: false }),
      w = value.make(),
      renderer = app(value, w)
    value.lifecycle.snapshot('{"revision":1,"instances":[4]}')
    renderer.mount()
    w.close()
    expect(w.warnings).toBe(1)
    expect(w.destroyed).toBe(false)
    expect(value.current).toBe(w)
  })
  it("once App unmounts the close goes ahead", () => {
    const value = windows({ app: false }),
      w = value.make(),
      renderer = app(value, w)
    value.lifecycle.snapshot('{"revision":1,"instances":[4]}')
    renderer.mount()()
    expect(renderer.listeners.size).toBe(0)
    w.close()
    expect(w.warnings).toBe(0)
    expect(w.destroyed).toBe(true)
    expect(value.current).toBeNull()
  })
  it("a reload withdraws the old App's hold until the new App mounts", () => {
    const value = windows({ app: false }),
      w = value.make()
    value.lifecycle.snapshot('{"revision":1,"instances":[4]}')
    app(value, w).mount()
    // did-navigate: the document whose App acknowledged is gone. The new
    // document has its own ipcRenderer and acknowledges on the same
    // WebContents once its App mounts.
    value.lifecycle.warningReceiver(w.webContents, false)
    const reloaded = app(value, w)
    const stop = reloaded.mount()
    w.close()
    expect(w.warnings).toBe(1)
    expect(w.destroyed).toBe(false)
    stop()
    w.close()
    expect(w.warnings).toBe(1)
    expect(w.destroyed).toBe(true)
  })
  it("a reload before the new App mounts lets the close go ahead", () => {
    const value = windows({ app: false }),
      w = value.make()
    value.lifecycle.snapshot('{"revision":1,"instances":[4]}')
    app(value, w).mount()
    value.lifecycle.warningReceiver(w.webContents, false)
    w.close()
    expect(w.warnings).toBe(0)
    expect(w.destroyed).toBe(true)
    expect(value.current).toBeNull()
  })
  it("the bridge acknowledges once per document and only withdraws after the last listener", () => {
    const sent: unknown[] = [],
      listeners = new Set<() => void>()
    const ipc = {
      on: (_: string, f: () => void) => {
        listeners.add(f)
      },
      removeListener: (_: string, f: () => void) => {
        listeners.delete(f)
      },
      send: (channel: string, value: unknown) => sent.push([channel, value])
    }
    const calls: unknown[][] = []
    const first = subscribeCloseWarning(ipc, (...args: unknown[]) => {
      calls.push(args)
    })
    const second = subscribeCloseWarning(ipc, () => {})
    expect(sent).toEqual([["close-warning-receiver", true]])
    for (const listener of listeners) (listener as any)({ sender: "event" })
    // The IPC event object never reaches App. A warning sent with no reasons
    // is the game warning.
    expect(calls).toEqual([[{ game: true, servers: false, installs: false }]])
    first()
    first()
    expect(sent).toHaveLength(1)
    second()
    expect(sent).toEqual([
      ["close-warning-receiver", true],
      ["close-warning-receiver", false]
    ])
    expect(listeners.size).toBe(0)
  })
  it("a core exit asks for a quit only when its Close Window games kept the launcher alive", () => {
    const value = windows(),
      w = value.make()
    // Startup, with no game or only an adopted one.
    value.lifecycle.beginCore("startup")
    expect(value.lifecycle.endCore("startup")).toBe(false)
    value.lifecycle.beginCore("adopted")
    value.lifecycle.snapshot('{"revision":1,"instances":[4]}', "adopted")
    expect(value.lifecycle.endCore("adopted")).toBe(false)
    // Hide and minimize launches never keep a windowless launcher alive.
    value.lifecycle.beginCore("hidden")
    value.lifecycle.event("GAME_LAUNCHED|1|1|hideWindow", "hidden")
    expect(w.hidden).toBe(true)
    expect(value.lifecycle.endCore("hidden")).toBe(false)
    // A quit already under way finishes on its own.
    value.lifecycle.beginCore("quitting")
    value.lifecycle.event("GAME_LAUNCHED|2|2|closeWindow", "quitting")
    expect(w.destroyed).toBe(true)
    value.lifecycle.confirmQuit()
    expect(value.lifecycle.endCore("quitting")).toBe(false)
  })
  it("a core exit clears the adopted guard and the Close Window keep-alive and ignores its late records", () => {
    const value = windows(),
      w = value.make()
    value.lifecycle.beginCore("first")
    value.lifecycle.snapshot('{"revision":1,"instances":[1]}', "first")
    value.lifecycle.event("GAME_LAUNCHED|1|7|closeWindow", "first")
    expect(w.destroyed).toBe(true)
    expect(value.lifecycle.keepAliveWithoutWindows()).toBe(true)
    expect(value.lifecycle.endCore("stale")).toBe(false)
    expect(value.lifecycle.gameRunning).toBe(true)
    // Its game was keeping the windowless launcher alive: the caller has to
    // make the quit decision 'window-all-closed' deferred.
    expect(value.lifecycle.endCore("first")).toBe(true)
    expect(value.lifecycle.gameRunning).toBe(false)
    expect(value.lifecycle.keepAliveWithoutWindows()).toBe(false)
    expect(value.lifecycle.endCore("first")).toBe(false)
    // Output the dead core printed before exiting, read afterwards.
    value.lifecycle.snapshot('{"revision":9,"instances":[1]}', "first")
    expect(value.lifecycle.gameRunning).toBe(false)
    const reopened = value.make()
    value.lifecycle.event("GAME_LAUNCHED|2|8|closeWindow", "first")
    expect(reopened.destroyed).toBe(false)
    reopened.close()
    expect(reopened.warnings).toBe(0)
    expect(reopened.destroyed).toBe(true)
    value.lifecycle.beginCore("second")
    value.lifecycle.snapshot('{"revision":1,"instances":[3]}', "second")
    expect(value.lifecycle.gameRunning).toBe(true)
  })
})
function protocol() {
  const sender = {},
    other = {},
    received: ProtocolDelivery[] = []
  const listeners = new Set<(event: unknown, value: ProtocolDelivery) => void>()
  const queue = new ProtocolQueue<object>((owner, delivery) => {
    received.push(delivery)
    for (const listener of listeners) listener(null, delivery)
  })
  queue.bind(sender)
  const ipc = {
    invoke: async () => queue.session(sender),
    on: (_: string, f: (e: unknown, v: ProtocolDelivery) => void) => {
      listeners.add(f)
    },
    removeListener: (
      _: string,
      f: (e: unknown, v: ProtocolDelivery) => void
    ) => {
      listeners.delete(f)
    },
    send: (channel: string, value: any) => {
      if (channel === "protocol-consumer-ready")
        queue.ready(sender, value.subscription, value.generation)
      else if (channel === "protocol-consumer-ack") queue.ack(sender, value)
      else queue.unsubscribe(sender, value)
    }
  }
  return { sender, other, queue, ipc, received, listeners }
}
describe("A window hidden for a Hide Window game when the core exits", () => {
  it("comes back, as nothing can report the game's exit any more", () => {
    const value = windows(),
      w = value.make()
    value.lifecycle.event("GAME_LAUNCHED|1|7|hideWindow")
    expect(w.hidden).toBe(true)
    expect(value.lifecycle.endCore()).toBe(false)
    expect(w.shown).toBe(1)
    expect(w.focused).toBe(1)
    // The dead core's late record changes nothing more.
    value.lifecycle.event("GAME_CLOSED|1|7|hideWindow")
    expect(w.shown).toBe(1)
    expect(value.creates).toBe(1)
  })
  it("stays hidden while GDLauncher is quitting, restarting or updating", () => {
    // The caller says a quit, restart or update is under way.
    const leaving = windows(),
      l = leaving.make()
    leaving.lifecycle.event("GAME_LAUNCHED|1|7|hideWindow")
    leaving.lifecycle.endCore(undefined, true)
    expect(l.shown).toBe(0)
    // A quit that started and hid the window.
    const pending = windows(),
      p = pending.make()
    pending.lifecycle.event("GAME_LAUNCHED|1|7|hideWindow")
    pending.lifecycle.quitStarted()
    pending.lifecycle.endCore()
    expect(p.shown).toBe(0)
    // A quit that was approved.
    const approved = windows(),
      a = approved.make()
    approved.lifecycle.event("GAME_LAUNCHED|1|7|hideWindow")
    approved.lifecycle.approveQuit()
    approved.lifecycle.endCore()
    expect(a.shown).toBe(0)
  })
  it("leaves alone a window that was not hidden for a game, and another core's exit", () => {
    const value = windows(),
      w = value.make()
    // Minimize keeps its taskbar entry; no launch action hides nothing.
    value.lifecycle.event("GAME_LAUNCHED|1|7|minimizeWindow")
    value.lifecycle.event("GAME_LAUNCHED|2|8|none")
    value.lifecycle.endCore()
    expect(w.shown).toBe(0)

    const sessions = windows(),
      s = sessions.make()
    sessions.lifecycle.beginCore("session-2")
    sessions.lifecycle.event("GAME_LAUNCHED|1|7|hideWindow", "session-2")
    // The exit of the core this one replaced.
    sessions.lifecycle.endCore("session-1")
    expect(s.shown).toBe(0)
    sessions.lifecycle.endCore("session-2")
    expect(s.shown).toBe(1)
  })
  it("does not touch a window that was replaced or is gone", () => {
    const value = windows(),
      first = value.make()
    value.lifecycle.event("GAME_LAUNCHED|1|7|hideWindow")
    // The user closed it and another window took its place.
    first.destroy()
    const second = value.make()
    value.lifecycle.endCore()
    expect(second.shown).toBe(0)

    const gone = windows(),
      g = gone.make()
    gone.lifecycle.event("GAME_LAUNCHED|1|7|hideWindow")
    g.destroy()
    expect(() => gone.lifecycle.endCore()).not.toThrow()
  })
})
describe("Close warning before a quit stops a server or an install", () => {
  const stops = (servers: boolean, installs: boolean, revision = 1) =>
    JSON.stringify({ revision, servers, installs })
  it("holds the last window's close and says what quitting stops", () => {
    const value = windows(),
      w = value.make()
    value.lifecycle.shutdownStops(stops(true, true))
    expect(value.lifecycle.stops).toEqual({ servers: true, installs: true })
    w.close()
    expect(w.destroyed).toBe(false)
    expect(w.reasons).toEqual([{ game: false, servers: true, installs: true }])
  })
  it("names a running game next to the server", () => {
    const value = windows(),
      w = value.make()
    value.lifecycle.snapshot('{"revision":1,"instances":[4]}')
    value.lifecycle.shutdownStops(stops(true, false))
    w.close()
    expect(w.reasons).toEqual([{ game: true, servers: true, installs: false }])
  })
  it("closes without asking once nothing would be stopped", () => {
    const value = windows(),
      w = value.make()
    value.lifecycle.shutdownStops(stops(false, true))
    value.lifecycle.shutdownStops(stops(false, false, 2))
    w.close()
    expect(w.warnings).toBe(0)
    expect(w.destroyed).toBe(true)
  })
  it("the close warning's setting switches the question off", () => {
    const value = windows({ warning: false }),
      w = value.make()
    value.lifecycle.shutdownStops(stops(true, true))
    w.close()
    expect(w.warnings).toBe(0)
    expect(w.destroyed).toBe(true)
  })
  it("does not ask when the close does not quit: another window stays open", () => {
    const value = windows({ otherWindows: 1 }),
      w = value.make()
    value.lifecycle.shutdownStops(stops(true, true))
    w.close()
    expect(w.warnings).toBe(0)
    expect(w.destroyed).toBe(true)
  })
  it("does not ask about servers while a Close Window game keeps the launcher running, only about the game", () => {
    const value = windows({ deferClosed: true }),
      launchedFrom = value.make()
    value.lifecycle.shutdownStops(stops(true, false))
    value.lifecycle.event("GAME_LAUNCHED|1|7|closeWindow")
    launchedFrom.finishClose()
    // The launch's own close is never held, with a server running or not.
    expect(launchedFrom.warnings).toBe(0)
    expect(value.lifecycle.keepAliveWithoutWindows()).toBe(true)
    value.lifecycle.snapshot('{"revision":1,"instances":[1]}')
    const shown = value.make()
    shown.close()
    expect(shown.reasons).toEqual([
      { game: true, servers: false, installs: false }
    ])
  })
  it("a confirmed quit is not asked again", () => {
    const value = windows(),
      w = value.make()
    value.lifecycle.shutdownStops(stops(true, false))
    value.lifecycle.confirmQuit()
    expect(value.quits).toBe(1)
    w.close()
    expect(w.warnings).toBe(0)
    expect(w.destroyed).toBe(true)
  })
  it("X before App mounts closes instead of doing nothing", () => {
    const value = windows({ app: false }),
      w = value.make()
    value.lifecycle.shutdownStops(stops(true, true))
    w.close()
    expect(w.warnings).toBe(0)
    expect(w.destroyed).toBe(true)
  })
  it("ignores stale, malformed and foreign records", () => {
    const value = windows()
    value.lifecycle.beginCore("session-1")
    value.lifecycle.shutdownStops(stops(true, false, 5), "session-1")
    // An older record, one from another core, and ones that are not the
    // record's shape change nothing.
    value.lifecycle.shutdownStops(stops(false, false, 4), "session-1")
    value.lifecycle.shutdownStops(stops(false, false, 9), "session-0")
    value.lifecycle.shutdownStops("{", "session-1")
    value.lifecycle.shutdownStops(
      '{"revision":6,"servers":"yes","installs":false}',
      "session-1"
    )
    value.lifecycle.shutdownStops(
      '{"revision":"7","servers":false,"installs":false}',
      "session-1"
    )
    expect(value.lifecycle.stops).toEqual({ servers: true, installs: false })
    value.lifecycle.shutdownStops(stops(false, true, 6), "session-1")
    expect(value.lifecycle.stops).toEqual({ servers: false, installs: true })
  })
  it("a core that exited or was replaced no longer arms the question", () => {
    const value = windows(),
      w = value.make()
    value.lifecycle.beginCore("session-1")
    value.lifecycle.shutdownStops(stops(true, true), "session-1")
    value.lifecycle.endCore("session-1")
    expect(value.lifecycle.stops).toEqual({ servers: false, installs: false })
    // A record it printed before exiting, read afterwards.
    value.lifecycle.shutdownStops(stops(true, true, 2), "session-1")
    expect(value.lifecycle.stops).toEqual({ servers: false, installs: false })
    value.lifecycle.beginCore("session-2")
    // The new core counts its records from 1 again.
    value.lifecycle.shutdownStops(stops(false, true, 1), "session-2")
    expect(value.lifecycle.stops).toEqual({ servers: false, installs: true })
    value.lifecycle.beginCore("session-3")
    expect(value.lifecycle.stops).toEqual({ servers: false, installs: false })
    w.close()
    expect(w.warnings).toBe(0)
  })
  it("the bridge hands App only the three known reasons", () => {
    const listeners = new Set<(...args: unknown[]) => void>()
    const ipc = {
      on: (_: string, f: (...args: unknown[]) => void) => {
        listeners.add(f)
      },
      removeListener: (_: string, f: (...args: unknown[]) => void) => {
        listeners.delete(f)
      },
      send: () => {}
    }
    const calls: unknown[] = []
    subscribeCloseWarning(ipc, (reasons) => calls.push(reasons))
    const [listener] = listeners
    listener({ sender: "event" }, { servers: true, installs: 1, extra: "x" })
    listener({ sender: "event" }, { game: true, servers: true, installs: true })
    listener({ sender: "event" }, "not an object")
    expect(calls).toEqual([
      { game: false, servers: true, installs: false },
      { game: true, servers: true, installs: true },
      { game: true, servers: false, installs: false }
    ])
  })
})
describe("App callback readiness", () => {
  it("late subscription consumes FIFO share/search only after callback and ACK", async () => {
    const value = protocol(),
      actions: string[] = []
    value.queue.enqueue("gdlauncher://share/ABC123")
    value.queue.enqueue("curseforge://install?addonId=123&fileId=456")
    expect(value.received).toHaveLength(0)
    const cleanup = subscribeProtocol(value.ipc, (url) =>
      acceptProtocolUrl(url, {
        share: (c) => actions.push(c),
        navigate: (r) => actions.push(r)
      })
    )
    await Promise.resolve()
    expect(value.received).toHaveLength(2)
    expect(actions).toHaveLength(2)
    expect(actions[0]).toBe("ABC123")
    cleanup()
    value.queue.enqueue("gdlauncher://share/NEXT")
    expect(value.received).toHaveLength(2)
    subscribeProtocol(value.ipc, (url) => actions.push(url))
    await Promise.resolve()
    expect(actions).toHaveLength(3)
  })
  it("early subscription and postsubscribe ingress accept once, duplicate live delivery only ACKs", async () => {
    const value = protocol()
    let count = 0
    subscribeProtocol(value.ipc, () => {
      count++
    })
    await Promise.resolve()
    value.queue.enqueue("gdlauncher://share/CONTROL")
    for (const listener of value.listeners) listener(null, value.received[0])
    expect(count).toBe(1)
    value.queue.enqueue("gdlauncher://share/SECOND")
    expect(count).toBe(2)
  })
  it("stale sender/generation/ID cannot consume; reload and recreated windows revoke", () => {
    const value = protocol()
    value.queue.enqueue("gdlauncher://share/ONE")
    value.queue.ready(value.other, "bad", 0)
    expect(value.received).toHaveLength(0)
    value.queue.ready(value.sender, "1", value.queue.session(value.sender)!)
    const first = value.received[0]
    value.queue.ack(value.other, first)
    value.queue.ack(value.sender, { ...first, id: 999 })
    value.queue.revoke(value.sender)
    value.queue.ack(value.sender, first)
    value.queue.ready(value.sender, "2", value.queue.session(value.sender)!)
    expect(value.received[1].id).toBe(first.id)
    value.queue.close(value.sender)
    value.queue.bind(value.other)
    value.queue.ready(value.other, "3", value.queue.session(value.other)!)
    expect(value.received[2].id).toBe(first.id)
    expect(value.received[2].generation).not.toBe(first.generation)
  })
  it("callback failure retains entry and reports safely without ACK", async () => {
    const value = protocol()
    let reported = ""
    value.queue.enqueue("gdlauncher://share/FAIL")
    const cleanup = subscribeProtocol(
      value.ipc,
      () => {
        throw Error("synthetic")
      },
      (s) => {
        reported = s
      }
    )
    await Promise.resolve()
    expect(reported).toContain("pending")
    cleanup()
    let calls = 0
    subscribeProtocol(value.ipc, () => {
      calls++
    })
    await Promise.resolve()
    expect(calls).toBe(1)
  })
})
async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "gdl-db-"))
  for (const [name, bytes] of [
    ["gdl_conf.db", "original"],
    ["gdl_conf.db-wal", "wal"],
    ["gdl_conf.db-shm", "shm"]
  ])
    await fs.writeFile(path.join(root, name), bytes)
  const snapshot = path.join(root, "gdl_conf.backup-stable.db")
  let stopped = 0,
    restarted = 0
  return {
    root,
    snapshot,
    // What the core named in this start.
    offer: { path: snapshot, takenAt: 1763942400000 },
    stopCore: async () => {
      stopped++
    },
    restart: () => {
      restarted++
    },
    get stopped() {
      return stopped
    },
    get restarted() {
      return restarted
    }
  }
}
async function unchanged(root: string) {
  for (const [name, bytes] of [
    ["gdl_conf.db", "original"],
    ["gdl_conf.db-wal", "wal"],
    ["gdl_conf.db-shm", "shm"]
  ])
    expect(await fs.readFile(path.join(root, name), "utf8")).toBe(bytes)
}
/**
 * The file system calls of a volume whose folders answer a sync with EINVAL,
 * as a VirtualBox shared folder does. Files sync as usual.
 */
function refusingFolderSyncs() {
  const refused: string[] = []
  const open = async (file: any, ...args: any[]) => {
    const handle = await (fs.open as any)(file, ...args)
    if ((await handle.stat()).isDirectory())
      handle.sync = async () => {
        refused.push(String(file))
        throw Object.assign(Error("EINVAL: invalid argument, fsync"), {
          code: "EINVAL",
          errno: -os.constants.errno.EINVAL,
          syscall: "fsync"
        })
      }
    return handle
  }
  return { refused, files: { ...fs, open } as typeof fs }
}
// Windows does not sync folders at all.
const syncsFolders = process.platform !== "win32"
describe("data preserving restore and recovery retry", () => {
  it("missing allowed snapshot preserves all bytes without shutdown and retry through actual button succeeds", async () => {
    const value = await fixture(),
      button = {
        disabled: false,
        textContent: "Restore",
        style: { opacity: "1" }
      },
      error = { textContent: "" }
    const click = restoreSnapshotClick(button as any, error, () =>
      restoreDatabaseSnapshot(value.root, value.snapshot, value)
    )
    await click()
    await unchanged(value.root)
    expect(button.disabled).toBe(false)
    expect(error.textContent).toContain("missing")
    expect(value.stopped).toBe(0)
    await fs.writeFile(value.snapshot, "snapshot")
    await click()
    expect(button.disabled).toBe(true)
    expect(value.stopped).toBe(1)
    expect(value.restarted).toBe(1)
    expect(
      await fs.readFile(path.join(value.root, "gdl_conf.db"), "utf8")
    ).toBe("snapshot")
    for (const suffix of ["-wal", "-shm"])
      await expect(
        fs.stat(path.join(value.root, "gdl_conf.db" + suffix))
      ).rejects.toMatchObject({ code: "ENOENT" })
    const bundle = (await fs.readdir(value.root)).find((n) =>
      n.startsWith("gdl_conf.restore-originals-")
    )!
    await unchanged(path.join(value.root, bundle))
    await assertDatabaseRestoreReady(value.root)
  })
  it("wrong sibling and failed observed shutdown do not mutate/relaunch", async () => {
    const value = await fixture()
    await fs.writeFile(value.snapshot, "snapshot")
    expect(
      (
        await restoreDatabaseSnapshot(
          value.root,
          path.join(value.root, "foreign.db"),
          value
        )
      ).ok
    ).toBe(false)
    expect(value.stopped).toBe(0)
    const outcome = await restoreDatabaseSnapshot(value.root, value.snapshot, {
      ...value,
      stopCore: async () => {
        throw Error("unconfirmed core exit")
      }
    })
    expect(outcome.ok).toBe(false)
    await unchanged(value.root)
    expect(value.restarted).toBe(0)
  })
  it("required sidecar move failure renames the captured DB back and never relaunches", async () => {
    const value = await fixture()
    await fs.writeFile(value.snapshot, "snapshot")
    const files = {
      ...fs,
      rename: async (from: string, to: string) => {
        if (from.endsWith("-wal")) throw Error("synthetic access refusal")
        return fs.rename(from, to)
      }
    }
    const result = await restoreDatabaseSnapshot(value.root, value.snapshot, {
      ...value,
      files: files as typeof fs
    })
    expect(result.ok).toBe(false)
    await unchanged(value.root)
    expect(value.restarted).toBe(0)
    await assertDatabaseRestoreReady(value.root)
    expect(result.recoveryPath).toBeTruthy()
    expect(await fs.readdir(result.recoveryPath!)).toEqual([
      "snapshot-staged.db"
    ])
  })
  it("publication failure rolls back; copy failure leaves DB and sidecars untouched", async () => {
    const value = await fixture()
    await fs.writeFile(value.snapshot, "snapshot")
    const files = {
      ...fs,
      link: async (from: string, to: string) => {
        if (from.endsWith("snapshot-staged.db")) throw Error("publish failed")
        return fs.link(from, to)
      }
    }
    expect(
      (
        await restoreDatabaseSnapshot(value.root, value.snapshot, {
          ...value,
          files: files as typeof fs
        })
      ).ok
    ).toBe(false)
    await unchanged(value.root)
    const copyFiles = {
      ...fs,
      copyFile: async () => {
        throw Error("copy failed")
      }
    }
    expect(
      (
        await restoreDatabaseSnapshot(value.root, value.snapshot, {
          ...value,
          files: copyFiles as typeof fs
        })
      ).ok
    ).toBe(false)
    await unchanged(value.root)
    expect(value.restarted).toBe(0)
  })
  it("rollback on a link-unavailable volume renames, and copies nothing", async () => {
    const value = await fixture()
    await fs.writeFile(value.snapshot, "snapshot")
    const copied: string[] = []
    const files = {
      ...fs,
      rename: async (from: string, to: string) => {
        if (from.endsWith("-wal")) throw Error("sidecar preserve failed")
        return fs.rename(from, to)
      },
      link: async () => {
        throw Object.assign(Error("links unsupported"), { code: "ENOTSUP" })
      },
      copyFile: async (from: string, to: string, flags?: number) => {
        copied.push(path.basename(to))
        return fs.copyFile(from, to, flags)
      }
    }
    const result = await restoreDatabaseSnapshot(value.root, value.snapshot, {
      ...value,
      files: files as typeof fs
    })
    expect(result.ok).toBe(false)
    expect(value.restarted).toBe(0)
    expect(copied).toEqual(["snapshot-staged.db"])
    await unchanged(value.root)
    await assertDatabaseRestoreReady(value.root)
  })
  it("rollback falls back to the guarded copy when the rename back is refused", async () => {
    const value = await fixture()
    await fs.writeFile(value.snapshot, "snapshot")
    const files = {
      ...fs,
      rename: async (from: string, to: string) => {
        if (from.includes("restore-originals-")) throw Error("rename refused")
        return fs.rename(from, to)
      },
      link: async (from: string, to: string) => {
        if (from.endsWith("snapshot-staged.db")) throw Error("publish failed")
        return fs.link(from, to)
      }
    }
    const result = await restoreDatabaseSnapshot(value.root, value.snapshot, {
      ...value,
      files: files as typeof fs
    })
    expect(result.ok).toBe(false)
    await unchanged(value.root)
    await assertDatabaseRestoreReady(value.root)
  })
  it("intent retirement failure after publication keeps guard and never claims success", async () => {
    const value = await fixture()
    await fs.writeFile(value.snapshot, "snapshot")
    const files = {
      ...fs,
      unlink: async (file: string) => {
        if (file.endsWith(".gdl-db-restore.json")) throw Error("intent busy")
        return fs.unlink(file)
      }
    }
    const outcome = await restoreDatabaseSnapshot(value.root, value.snapshot, {
      ...value,
      files: files as typeof fs
    })
    expect(outcome.ok).toBe(false)
    expect(value.restarted).toBe(0)
    expect(
      await fs.readFile(path.join(value.root, "gdl_conf.db"), "utf8")
    ).toBe("snapshot")
    await unchanged(outcome.recoveryPath!)
    await expect(assertDatabaseRestoreReady(value.root)).rejects.toThrow(
      "needs recovery"
    )
  })
  it("the synchronous startup guard refuses exactly what the async one refuses", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "restore-sync-"))
    try {
      expect(() => assertDatabaseRestoreReadySync(root)).not.toThrow()
      await fs.writeFile(path.join(root, ".gdl-db-restore.json"), "{}")
      expect(() => assertDatabaseRestoreReadySync(root)).toThrow(
        "needs recovery"
      )
      await expect(assertDatabaseRestoreReady(root)).rejects.toThrow(
        "needs recovery"
      )
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  })
  it("foreign occupant makes rollback ambiguous; startup guard refuses partial originals", async () => {
    const value = await fixture()
    await fs.writeFile(value.snapshot, "snapshot")
    const files = {
      ...fs,
      rename: async (from: string, to: string) => {
        if (from.endsWith("-wal")) {
          await fs.writeFile(path.join(value.root, "gdl_conf.db"), "foreign")
          throw Error("interrupted")
        }
        return fs.rename(from, to)
      }
    }
    const outcome = await restoreDatabaseSnapshot(value.root, value.snapshot, {
      ...value,
      files: files as typeof fs
    })
    expect(outcome.ok).toBe(false)
    expect(
      await fs.readFile(path.join(value.root, "gdl_conf.db"), "utf8")
    ).toBe("foreign")
    expect(
      await fs.readFile(path.join(outcome.recoveryPath!, "gdl_conf.db"), "utf8")
    ).toBe("original")
    await expect(assertDatabaseRestoreReady(value.root)).rejects.toThrow(
      "needs recovery"
    )
    expect(value.restarted).toBe(0)
  })
  it("the guard's refusal also works on the screen that does not show Recover Database yet", async () => {
    const value = await fixture()
    await fs.writeFile(path.join(value.root, ".gdl-db-restore.json"), "{}")
    await expect(assertDatabaseRestoreReady(value.root)).rejects.toThrow(
      "Restart GDLauncher if you do not see Recover Database on this screen"
    )
  })
  it("thrown IPC and unsafe failure text are handled via textContent and Retry", async () => {
    const button = {
        disabled: false,
        textContent: "Restore",
        style: { opacity: "1" }
      },
      error = { textContent: "" }
    await restoreSnapshotClick(button as any, error, async () => {
      throw Error("ipc")
    })()
    expect(button.disabled).toBe(false)
    expect(button.textContent).toBe("Retry Restore")
    await restoreSnapshotClick(button as any, error, async () => ({
      ok: false,
      message: "<img src=x>"
    }))()
    expect(error.textContent).toBe("<img src=x>")
  })
})
it("reload delayed prior readiness cannot suppress current subscription redelivery", () => {
  const sender = {},
    deliveries: ProtocolDelivery[] = []
  const queue = new ProtocolQueue<object>((_, delivery) =>
    deliveries.push(delivery)
  )
  queue.bind(sender)
  queue.enqueue("gdlauncher://share/PENDING")
  const oldGeneration = queue.session(sender)!
  queue.revoke(sender)
  queue.ready(sender, "1", oldGeneration) // delayed pre-navigation readiness is rejected
  expect(deliveries).toHaveLength(0)
  queue.ready(sender, "1", queue.session(sender)!) // new renderer revision can restart at 1
  expect(deliveries).toHaveLength(1)
})
it("supported link-unsupported filesystem still restores a known snapshot safely", async () => {
  const value = await fixture()
  await fs.writeFile(value.snapshot, "snapshot")
  const files = {
    ...fs,
    link: async () => {
      throw Object.assign(Error("unsupported links"), { code: "ENOTSUP" })
    }
  }
  const result = await restoreDatabaseSnapshot(value.root, value.snapshot, {
    ...value,
    files: files as typeof fs
  })
  expect(result.ok).toBe(true)
  expect(await fs.readFile(path.join(value.root, "gdl_conf.db"), "utf8")).toBe(
    "snapshot"
  )
})

it("exclusive publication refuses occupied destination without overwriting or unsafe unlink", async () => {
  const value = await fixture()
  await fs.writeFile(value.snapshot, "snapshot")
  let exclusiveCalls = 0
  const files = {
    ...fs,
    link: async (from: string, to: string) => {
      if (from.endsWith("snapshot-staged.db")) {
        await fs.writeFile(to, "foreign")
        throw Object.assign(Error("occupied"), { code: "EEXIST" })
      }
      return fs.link(from, to)
    },
    copyFile: async (from: string, to: string, flags?: number) => {
      if (from.endsWith("snapshot-staged.db")) exclusiveCalls++
      return fs.copyFile(from, to, flags)
    }
  }
  const result = await restoreDatabaseSnapshot(value.root, value.snapshot, {
    ...value,
    files: files as typeof fs
  })
  expect(result.ok).toBe(false)
  expect(exclusiveCalls).toBe(0)
  expect(value.restarted).toBe(0)
  expect(await fs.readFile(path.join(value.root, "gdl_conf.db"), "utf8")).toBe(
    "foreign"
  )
  // Only the original with nowhere to go stays in the bundle.
  expect(
    await fs.readFile(path.join(result.recoveryPath!, "gdl_conf.db"), "utf8")
  ).toBe("original")
  expect(
    await fs.readFile(path.join(value.root, "gdl_conf.db-wal"), "utf8")
  ).toBe("wal")
  await expect(assertDatabaseRestoreReady(value.root)).rejects.toThrow(
    "needs recovery"
  )
})
it("partial exclusive copy retains original bundle and guards startup", async () => {
  const value = await fixture()
  await fs.writeFile(value.snapshot, "snapshot")
  const files = {
    ...fs,
    link: async () => {
      throw Object.assign(Error("unsupported"), { code: "ENOTSUP" })
    },
    copyFile: async (from: string, to: string, flags?: number) => {
      if (from.endsWith("snapshot-staged.db")) {
        await fs.writeFile(to, "partial", { flag: "wx" })
        throw Error("partial IO")
      }
      return fs.copyFile(from, to, flags)
    }
  }
  const result = await restoreDatabaseSnapshot(value.root, value.snapshot, {
    ...value,
    files: files as typeof fs
  })
  expect(result.ok).toBe(false)
  expect(value.restarted).toBe(0)
  expect(await fs.readFile(path.join(value.root, "gdl_conf.db"), "utf8")).toBe(
    "partial"
  )
  expect(
    await fs.readFile(path.join(result.recoveryPath!, "gdl_conf.db"), "utf8")
  ).toBe("original")
  expect(
    await fs.readFile(path.join(value.root, "gdl_conf.db-wal"), "utf8")
  ).toBe("wal")
  await expect(assertDatabaseRestoreReady(value.root)).rejects.toThrow(
    "needs recovery"
  )
})
it("permission/link IO errors never use fallback; rollback renames the originals back", async () => {
  const value = await fixture()
  await fs.writeFile(value.snapshot, "snapshot")
  let fallback = 0
  const files = {
    ...fs,
    link: async () => {
      throw Object.assign(Error("permission"), { code: "EACCES" })
    },
    copyFile: async (from: string, to: string, flags?: number) => {
      if (from.endsWith("snapshot-staged.db")) fallback++
      return fs.copyFile(from, to, flags)
    }
  }
  const result = await restoreDatabaseSnapshot(value.root, value.snapshot, {
    ...value,
    files: files as typeof fs
  })
  expect(result.ok).toBe(false)
  expect(fallback).toBe(0)
  await unchanged(value.root)
  await assertDatabaseRestoreReady(value.root)
  expect(value.restarted).toBe(0)
})
describe("restore on a volume without hard links", () => {
  it.each(["EPERM", "EISDIR", "EINVAL"])(
    "%s from the hard link restores through the guarded copy",
    async (code) => {
      const value = await fixture()
      await fs.writeFile(value.snapshot, "snapshot")
      const files = {
        ...fs,
        link: async () => {
          throw Object.assign(Error("no hard links here"), { code })
        }
      }
      const result = await restoreDatabaseSnapshot(value.root, value.snapshot, {
        ...value,
        files: files as typeof fs
      })
      expect(result.ok).toBe(true)
      expect(value.restarted).toBe(1)
      expect(
        await fs.readFile(path.join(value.root, "gdl_conf.db"), "utf8")
      ).toBe("snapshot")
      await unchanged(result.recoveryPath!)
      await assertDatabaseRestoreReady(value.root)
    }
  )
  it("a failed restore puts the originals back and leaves the launcher able to start", async () => {
    const value = await fixture()
    await fs.writeFile(value.snapshot, "snapshot")
    const files = {
      ...fs,
      link: async () => {
        throw Object.assign(Error("no hard links here"), { code: "EPERM" })
      },
      copyFile: async (from: string, to: string, flags?: number) => {
        // The staged copy of the snapshot works; moving it into place does not.
        if (from.endsWith("snapshot-staged.db"))
          throw Object.assign(Error("disk trouble"), { code: "EIO" })
        return fs.copyFile(from, to, flags)
      }
    }
    const result = await restoreDatabaseSnapshot(value.root, value.snapshot, {
      ...value,
      files: files as typeof fs
    })
    expect(result.ok).toBe(false)
    if (result.ok) throw Error("must fail")
    expect(result.message).toContain("Current database files were retained")
    expect(result.message).toContain("disk trouble")
    await unchanged(value.root)
    await assertDatabaseRestoreReady(value.root)
    expect(value.restarted).toBe(0)
  })
  it.runIf(syncsFolders)(
    "a failed restore on a volume that refuses folder syncs puts the originals back without asking for recovery",
    async () => {
      const value = await fixture()
      await fs.writeFile(value.snapshot, "snapshot")
      const volume = refusingFolderSyncs()
      const files = {
        ...volume.files,
        link: async () => {
          throw Object.assign(Error("no hard links here"), { code: "EPERM" })
        },
        copyFile: async (from: string, to: string, flags?: number) => {
          if (from.endsWith("snapshot-staged.db"))
            throw Object.assign(Error("disk trouble"), { code: "EIO" })
          return fs.copyFile(from, to, flags)
        }
      }
      const result = await restoreDatabaseSnapshot(value.root, value.snapshot, {
        ...value,
        files: files as typeof fs
      })
      expect(volume.refused).toContain(await fs.realpath(value.root))
      expect(result.ok).toBe(false)
      if (result.ok) throw Error("must fail")
      expect(result.message).toContain("Current database files were retained")
      expect(result.message).not.toContain("manual recovery")
      await unchanged(value.root)
      await assertDatabaseRestoreReady(value.root)
      expect(value.restarted).toBe(0)
    }
  )
  it("a moved original with a new file number still rolls back by its bytes", async () => {
    const value = await fixture()
    await fs.writeFile(value.snapshot, "snapshot")
    // Windows FAT volumes number a file again when it moves to another folder.
    const lstat = async (file: string) => {
      const stat = await fs.lstat(file)
      if (file.includes("restore-originals-"))
        Object.defineProperty(stat, "ino", { value: stat.ino + 1 })
      return stat
    }
    const files = {
      ...fs,
      lstat,
      link: async (from: string, to: string) => {
        if (from.endsWith("snapshot-staged.db")) throw Error("publish failed")
        return fs.link(from, to)
      }
    }
    const result = await restoreDatabaseSnapshot(value.root, value.snapshot, {
      ...value,
      files: files as unknown as typeof fs
    })
    expect(result.ok).toBe(false)
    await unchanged(value.root)
    await assertDatabaseRestoreReady(value.root)
  })
})
describe("restore refusals say why", () => {
  it("keeping the launcher open is reported as that, not as a snapshot problem", async () => {
    const value = await fixture()
    await fs.writeFile(value.snapshot, "snapshot")
    const result = await restoreDatabaseSnapshot(value.root, value.snapshot, {
      ...value,
      stopCore: async () => {
        throw new DatabaseRefusal("GDLauncher was kept open")
      }
    })
    expect(result).toEqual({
      ok: false,
      recoveryPath: undefined,
      message: "GDLauncher was kept open"
    })
    await unchanged(value.root)
  })
  it("a pending restore names the way out", async () => {
    const value = await fixture()
    await fs.writeFile(value.snapshot, "snapshot")
    await fs.writeFile(path.join(value.root, ".gdl-db-restore.json"), "{}")
    const result = await restoreDatabaseSnapshot(
      value.root,
      value.snapshot,
      value
    )
    expect(result.ok ? "" : result.message).toContain("Recover Database")
    expect(value.stopped).toBe(0)
  })
  it("a data folder that cannot be reached is named, with what to do", async () => {
    const value = await fixture()
    const gone = path.join(value.root, "unplugged")
    const result = await restoreDatabaseSnapshot(
      gone,
      path.join(gone, "gdl_conf.backup-stable.db"),
      value
    )
    expect(result.ok ? "" : result.message).toContain(gone)
    expect(result.ok ? "" : result.message).toContain("reconnect")
    expect(value.stopped).toBe(0)
  })
  it("a snapshot too large for the drive is refused before the core is stopped", async () => {
    const value = await fixture()
    await fs.writeFile(value.snapshot, "snapshot")
    const files = {
      ...fs,
      statfs: async () => ({ blocks: 100, bavail: 0, bsize: 4096 })
    }
    const result = await restoreDatabaseSnapshot(value.root, value.snapshot, {
      ...value,
      files: files as unknown as typeof fs
    })
    expect(result.ok ? "" : result.message).toContain("Free up some space")
    expect(value.stopped).toBe(0)
    await unchanged(value.root)
  })
  // The snapshot is 8 bytes and the drive has room for it, but not for it twice.
  const roomForOneCopy = {
    statfs: async () => ({ blocks: 100, bavail: 10, bsize: 1 })
  }
  it("a volume without hard links needs room for a second copy, and is told before anything moves", async () => {
    const value = await fixture()
    await fs.writeFile(value.snapshot, "snapshot")
    const result = await restoreDatabaseSnapshot(value.root, value.snapshot, {
      ...value,
      files: {
        ...fs,
        ...roomForOneCopy,
        link: async () => {
          throw Object.assign(Error("no hard links here"), { code: "EPERM" })
        }
      } as unknown as typeof fs
    })
    expect(result.ok ? "" : result.message).toContain("Free up some space")
    expect(value.stopped).toBe(0)
    await unchanged(value.root)
    // Nothing stays behind from asking: no staged copy, no scratch file.
    expect((await fs.readdir(value.root)).sort()).toEqual(
      [
        "gdl_conf.db",
        "gdl_conf.db-shm",
        "gdl_conf.db-wal",
        "gdl_conf.backup-stable.db"
      ].sort()
    )
  })
  it("a volume with hard links only needs room for the one copy", async () => {
    const value = await fixture()
    await fs.writeFile(value.snapshot, "snapshot")
    const result = await restoreDatabaseSnapshot(value.root, value.snapshot, {
      ...value,
      files: { ...fs, ...roomForOneCopy } as unknown as typeof fs
    })
    expect(result).toMatchObject({ ok: true })
    expect(
      (await fs.readdir(value.root)).filter((name) => name.includes("probe"))
    ).toEqual([])
  })
  it("a hard link failing for another reason is found before any original moves", async () => {
    const value = await fixture()
    await fs.writeFile(value.snapshot, "snapshot")
    const result = await restoreDatabaseSnapshot(value.root, value.snapshot, {
      ...value,
      files: {
        ...fs,
        link: async () => {
          throw Object.assign(Error("disk trouble"), { code: "EIO" })
        }
      } as typeof fs
    })
    expect(result.ok ? "" : result.message).toContain("disk trouble")
    expect(result.recoveryPath).toBeUndefined()
    expect(value.stopped).toBe(0)
    await unchanged(value.root)
    await assertDatabaseRestoreReady(value.root)
  })
})
describe("restore on a linked data folder", () => {
  it.each(["the link", "the real folder, as the core reports it"])(
    "restores a snapshot named through %s",
    async (named) => {
      const value = await fixture()
      await fs.writeFile(value.snapshot, "snapshot")
      const linked = await fs.mkdtemp(path.join(os.tmpdir(), "gdl-link-"))
      const link = path.join(linked, "data")
      await fs.symlink(value.root, link, "junction")
      const result = await restoreDatabaseSnapshot(
        link,
        named === "the link"
          ? path.join(link, "gdl_conf.backup-stable.db")
          : value.snapshot,
        value
      )
      expect(result).toMatchObject({ ok: true })
      expect(value.restarted).toBe(1)
      expect(await fs.readFile(path.join(link, "gdl_conf.db"), "utf8")).toBe(
        "snapshot"
      )
      expect((await fs.lstat(link)).isSymbolicLink()).toBe(true)
    }
  )
  it("still refuses a snapshot from another folder", async () => {
    const value = await fixture()
    const other = await fs.mkdtemp(path.join(os.tmpdir(), "gdl-other-"))
    await fs.writeFile(path.join(other, "gdl_conf.backup-stable.db"), "foreign")
    const result = await restoreDatabaseSnapshot(
      value.root,
      path.join(other, "gdl_conf.backup-stable.db"),
      value
    )
    expect(result.ok).toBe(false)
    expect(value.stopped).toBe(0)
    await unchanged(value.root)
  })
  it("a database file that is a link stays refused", async () => {
    const value = await fixture()
    await fs.writeFile(value.snapshot, "snapshot")
    const other = await fs.mkdtemp(path.join(os.tmpdir(), "gdl-other-"))
    await fs.writeFile(path.join(other, "wal"), "elsewhere")
    await fs.unlink(path.join(value.root, "gdl_conf.db-wal"))
    await fs.symlink(
      path.join(other, "wal"),
      path.join(value.root, "gdl_conf.db-wal")
    )
    const result = await restoreDatabaseSnapshot(
      value.root,
      value.snapshot,
      value
    )
    expect(result.ok).toBe(false)
    expect(value.stopped).toBe(0)
  })
})
describe("Recover Database after an interrupted restore", () => {
  const INTENT = ".gdl-db-restore.json"
  const sha = (bytes: string) =>
    createHash("sha256").update(bytes).digest("hex")
  const recorded = (bytes: string) => ({
    dev: 1,
    ino: 1,
    size: Buffer.byteLength(bytes),
    sha256: sha(bytes)
  })
  /** What a restore leaves when it stops with `moved` in its bundle. */
  async function interrupted(moved: string[]) {
    const value = await fixture()
    const bundle = path.join(value.root, "gdl_conf.restore-originals-fixture")
    await fs.mkdir(bundle)
    await fs.writeFile(path.join(bundle, "snapshot-staged.db"), "snapshot")
    for (const name of moved)
      await fs.rename(path.join(value.root, name), path.join(bundle, name))
    await fs.writeFile(
      path.join(value.root, INTENT),
      JSON.stringify({
        version: 1,
        bundle: path.basename(bundle),
        originals: {
          "gdl_conf.db": recorded("original"),
          "gdl_conf.db-wal": recorded("wal"),
          "gdl_conf.db-shm": recorded("shm")
        }
      })
    )
    return Object.assign(value, { bundle })
  }
  const allMoved = ["gdl_conf.db", "gdl_conf.db-wal", "gdl_conf.db-shm"]
  it("puts back originals a crash left in the bundle, and the launcher can start", async () => {
    const value = await interrupted(["gdl_conf.db", "gdl_conf.db-wal"])
    const result = await recoverInterruptedRestore(value.root, value)
    expect(result).toMatchObject({ ok: true, restored: false })
    await unchanged(value.root)
    await assertDatabaseRestoreReady(value.root)
    expect(value.restarted).toBe(1)
    expect(value.stopped).toBe(1)
  })
  it("finishes a restore that only had its marker left to remove", async () => {
    const value = await interrupted(allMoved)
    await fs.link(
      path.join(value.bundle, "snapshot-staged.db"),
      path.join(value.root, "gdl_conf.db")
    )
    const result = await recoverInterruptedRestore(value.root, value)
    expect(result).toMatchObject({ ok: true, restored: true })
    expect(
      await fs.readFile(path.join(value.root, "gdl_conf.db"), "utf8")
    ).toBe("snapshot")
    await unchanged(value.bundle)
    await assertDatabaseRestoreReady(value.root)
    expect(value.restarted).toBe(1)
  })
  it("finishes the restore whose marker removal failed, end to end", async () => {
    const value = await fixture()
    await fs.writeFile(value.snapshot, "snapshot")
    const outcome = await restoreDatabaseSnapshot(value.root, value.snapshot, {
      ...value,
      files: {
        ...fs,
        unlink: async (file: string) => {
          if (file.endsWith(INTENT)) throw Error("intent busy")
          return fs.unlink(file)
        }
      } as typeof fs
    })
    expect(outcome.ok).toBe(false)
    expect(outcome.ok ? "" : outcome.message).toContain("Recover Database")
    const result = await recoverInterruptedRestore(value.root, value)
    expect(result).toMatchObject({ ok: true, restored: true })
    expect(
      await fs.readFile(path.join(value.root, "gdl_conf.db"), "utf8")
    ).toBe("snapshot")
    await assertDatabaseRestoreReady(value.root)
  })
  it.runIf(syncsFolders).each([
    ["with every file in place", []],
    ["after putting back originals left in the bundle", allMoved]
  ])(
    "finishes on a volume that refuses folder syncs, %s",
    async (_label, moved) => {
      const value = await interrupted(moved),
        volume = refusingFolderSyncs()
      const result = await recoverInterruptedRestore(value.root, {
        ...value,
        files: volume.files
      })
      expect(volume.refused).toContain(await fs.realpath(value.root))
      expect(result).toMatchObject({ ok: true, restored: false })
      await expect(
        fs.lstat(path.join(value.root, INTENT))
      ).rejects.toMatchObject({ code: "ENOENT" })
      await unchanged(value.root)
      await assertDatabaseRestoreReady(value.root)
      expect(value.restarted).toBe(1)
    }
  )
  it("removes a partial copy of the snapshot and puts the originals back", async () => {
    const value = await interrupted(allMoved)
    await fs.writeFile(path.join(value.root, "gdl_conf.db"), "snap")
    const result = await recoverInterruptedRestore(value.root, value)
    expect(result).toMatchObject({ ok: true, restored: false })
    await unchanged(value.root)
    await assertDatabaseRestoreReady(value.root)
  })
  it.each([
    ["a foreign database", "gdl_conf.db", "foreign"],
    ["a foreign sidecar", "gdl_conf.db-wal", "foreign"]
  ])("changes nothing when %s holds the path", async (_label, name, bytes) => {
    const value = await interrupted(allMoved)
    await fs.writeFile(path.join(value.root, name), bytes)
    const result = await recoverInterruptedRestore(value.root, value)
    expect(result.ok).toBe(false)
    expect(result.ok ? "" : result.message).toContain("Discord")
    expect(await fs.readFile(path.join(value.root, name), "utf8")).toBe(bytes)
    await unchanged(value.bundle)
    await expect(assertDatabaseRestoreReady(value.root)).rejects.toThrow(
      "needs recovery"
    )
    expect(value.restarted).toBe(0)
  })
  it("changes nothing when a preserved original no longer matches its record", async () => {
    const value = await interrupted(allMoved)
    await fs.writeFile(path.join(value.bundle, "gdl_conf.db"), "tampered")
    const result = await recoverInterruptedRestore(value.root, value)
    expect(result.ok).toBe(false)
    expect(
      await fs.readFile(path.join(value.bundle, "gdl_conf.db"), "utf8")
    ).toBe("tampered")
    expect(
      await fs.readFile(path.join(value.bundle, "gdl_conf.db-wal"), "utf8")
    ).toBe("wal")
    await expect(assertDatabaseRestoreReady(value.root)).rejects.toThrow(
      "needs recovery"
    )
  })
  it("a marker cut short before anything moved is cleared when the database is there", async () => {
    const value = await fixture()
    await fs.writeFile(path.join(value.root, INTENT), '{"version":1,"bun')
    const result = await recoverInterruptedRestore(value.root, value)
    expect(result).toMatchObject({ ok: true, restored: false })
    await unchanged(value.root)
    await assertDatabaseRestoreReady(value.root)
  })
  it.each([
    ["an unreadable marker and no database", '{"version":1,"bun', true],
    ["a marker of another version", '{"version":2}', false],
    [
      "a bundle outside the data folder",
      '{"version":1,"bundle":"../elsewhere","originals":{}}',
      false
    ]
  ])("refuses %s", async (_label, intent, removeDatabase) => {
    const value = await fixture()
    await fs.writeFile(path.join(value.root, INTENT), intent)
    if (removeDatabase) await fs.unlink(path.join(value.root, "gdl_conf.db"))
    const result = await recoverInterruptedRestore(value.root, value)
    expect(result.ok).toBe(false)
    await expect(assertDatabaseRestoreReady(value.root)).rejects.toThrow(
      "needs recovery"
    )
    expect(value.restarted).toBe(0)
  })
  it.each(["EBUSY", "EIO", "EACCES"])(
    "a marker that fails to read with %s changes nothing, however the files look, and says to retry",
    async (code) => {
      const value = await interrupted(allMoved)
      await fs.writeFile(path.join(value.root, "gdl_conf.db"), "snap")
      const files = {
        ...fs,
        readFile: async (file: string, options?: unknown) => {
          if (String(file).endsWith(INTENT))
            throw Object.assign(Error("marker busy"), { code })
          return (fs.readFile as any)(file, options)
        }
      } as typeof fs
      const result = await recoverInterruptedRestore(value.root, {
        ...value,
        files
      })
      expect(result.ok).toBe(false)
      expect(result.ok ? "" : result.message).toContain(
        "then choose Recover Database again"
      )
      expect(value.restarted).toBe(0)
      expect(
        await fs.readFile(path.join(value.root, "gdl_conf.db"), "utf8")
      ).toBe("snap")
      await unchanged(value.bundle)
      await expect(assertDatabaseRestoreReady(value.root)).rejects.toThrow(
        "needs recovery"
      )
      // The way out: once the read works, the same click undoes the restore.
      expect(await recoverInterruptedRestore(value.root, value)).toMatchObject({
        ok: true,
        restored: false
      })
      await unchanged(value.root)
    }
  )
  it("a garbled marker with an original in a bundle is refused: something did move", async () => {
    const value = await interrupted(allMoved)
    await fs.writeFile(path.join(value.root, "gdl_conf.db"), "snap")
    await fs.writeFile(path.join(value.root, INTENT), "\u0000\u0000garbage")
    const result = await recoverInterruptedRestore(value.root, value)
    expect(result.ok).toBe(false)
    expect(result.ok ? "" : result.message).toContain("Discord")
    await unchanged(value.bundle)
    await expect(assertDatabaseRestoreReady(value.root)).rejects.toThrow(
      "needs recovery"
    )
    expect(value.restarted).toBe(0)
  })
  it("a garbled marker is cleared when the bundle only holds the staged snapshot", async () => {
    const value = await interrupted([])
    await fs.writeFile(path.join(value.root, INTENT), '{"version":1,"bun')
    const result = await recoverInterruptedRestore(value.root, value)
    expect(result).toMatchObject({ ok: true, restored: false })
    await unchanged(value.root)
    await assertDatabaseRestoreReady(value.root)
  })
  it.each(["gdl_conf.db", "gdl_conf.db-wal", "gdl_conf.db-shm"])(
    "removes the part of %s a crashed rollback copied, and puts the original back",
    async (name) => {
      const value = await interrupted(allMoved)
      const whole = await fs.readFile(path.join(value.bundle, name))
      await fs.writeFile(path.join(value.root, name), whole.subarray(0, 2))
      const result = await recoverInterruptedRestore(value.root, value)
      expect(result).toMatchObject({ ok: true, restored: false })
      await unchanged(value.root)
      await assertDatabaseRestoreReady(value.root)
    }
  )
  it("recognises an interrupted copy at full size with the rest still zero, as Windows leaves it", async () => {
    const value = await interrupted(allMoved)
    await fs.writeFile(
      path.join(value.root, "gdl_conf.db"),
      Buffer.concat([Buffer.from("snap"), Buffer.alloc(4)])
    )
    await fs.writeFile(
      path.join(value.root, "gdl_conf.db-wal"),
      Buffer.from([0x77, 0, 0])
    )
    const result = await recoverInterruptedRestore(value.root, value)
    expect(result).toMatchObject({ ok: true, restored: false })
    await unchanged(value.root)
  })
  it("a file with its own bytes after the shared start is not a partial copy", async () => {
    const value = await interrupted(allMoved)
    await fs.writeFile(path.join(value.root, "gdl_conf.db-wal"), "wax")
    const result = await recoverInterruptedRestore(value.root, value)
    expect(result.ok).toBe(false)
    expect(
      await fs.readFile(path.join(value.root, "gdl_conf.db-wal"), "utf8")
    ).toBe("wax")
    await unchanged(value.bundle)
  })
  it.each([
    ["the bundle", (bundle: string) => fs.rm(bundle, { recursive: true })],
    [
      "the staged snapshot",
      (bundle: string) => fs.unlink(path.join(bundle, "snapshot-staged.db"))
    ]
  ])(
    "with every original in place, %s is not needed to clear the marker",
    async (_label, tidy) => {
      const value = await interrupted([])
      await tidy(value.bundle)
      const result = await recoverInterruptedRestore(value.root, value)
      expect(result).toMatchObject({ ok: true, restored: false })
      await unchanged(value.root)
      await assertDatabaseRestoreReady(value.root)
      expect(value.restarted).toBe(1)
    }
  )
  it.each([
    ["an original that changed", "gdl_conf.db", "changed"],
    ["a file the restore never recorded", "gdl_conf.pre-downgrade.db", null]
  ])("without the bundle, %s is still refused", async (_label, name, bytes) => {
    const value = await interrupted([])
    await fs.rm(value.bundle, { recursive: true })
    if (bytes) await fs.writeFile(path.join(value.root, name), bytes)
    else {
      // The marker says there was no WAL; one is there now.
      const marker = JSON.parse(
        await fs.readFile(path.join(value.root, INTENT), "utf8")
      )
      delete marker.originals["gdl_conf.db-wal"]
      await fs.writeFile(path.join(value.root, INTENT), JSON.stringify(marker))
    }
    const result = await recoverInterruptedRestore(value.root, value)
    expect(result.ok).toBe(false)
    expect(value.restarted).toBe(0)
    await expect(assertDatabaseRestoreReady(value.root)).rejects.toThrow(
      "needs recovery"
    )
  })
  describe("interrupted itself, then run again", () => {
    /** `fs` that fails its Nth call, before or after doing the work. */
    function failingAt(call: number, when: "before" | "after") {
      let calls = 0
      const files = new Proxy(fs, {
        get(target, name) {
          const value = Reflect.get(target, name)
          if (typeof value !== "function") return value
          return async (...args: unknown[]) => {
            const fails = ++calls === call
            const crash = () => {
              throw Object.assign(Error("crash"), { code: "EIO" })
            }
            if (fails && when === "before") crash()
            const result = await value.apply(target, args)
            if (fails) {
              // A crashed process leaves no file open.
              if (typeof result?.close === "function") await result.close()
              crash()
            }
            return result
          }
        }
      })
      return { files, reached: () => calls >= call }
    }
    const partialSnapshot = async () => {
      const value = await interrupted(allMoved)
      await fs.writeFile(path.join(value.root, "gdl_conf.db"), "snap")
      return value
    }
    const wholeSnapshot = async () => {
      const value = await interrupted(allMoved)
      await fs.writeFile(path.join(value.root, "gdl_conf.db"), "snapshot")
      return value
    }
    const partialOriginal = async () => {
      const value = await interrupted(allMoved)
      await fs.writeFile(path.join(value.root, "gdl_conf.db-wal"), "wa")
      return value
    }
    it.each([
      ["some originals moved", () => interrupted(["gdl_conf.db"]), "original"],
      ["a partial snapshot", partialSnapshot, "original"],
      ["a partial original", partialOriginal, "original"],
      ["a whole snapshot", wholeSnapshot, "snapshot"]
    ] as const)(
      "%s ends up whole, wherever it was cut off",
      async (_label, state, database) => {
        for (const when of ["before", "after"] as const) {
          for (let call = 1; ; call++) {
            const value = await state()
            const { files, reached } = failingAt(call, when)
            await recoverInterruptedRestore(value.root, { ...value, files })
            const done = !reached()
            const again = await recoverInterruptedRestore(value.root, value)
            expect(again.ok).toBe(true)
            expect(
              await fs.readFile(path.join(value.root, "gdl_conf.db"), "utf8")
            ).toBe(database)
            await (database === "original"
              ? unchanged(value.root)
              : unchanged(value.bundle))
            await assertDatabaseRestoreReady(value.root)
            if (done) {
              expect(call).toBeGreaterThan(5)
              break
            }
          }
        }
      },
      60_000
    )
  })
  it("works through a linked data folder", async () => {
    const value = await interrupted(allMoved)
    const linked = await fs.mkdtemp(path.join(os.tmpdir(), "gdl-link-"))
    const link = path.join(linked, "data")
    await fs.symlink(value.root, link, "junction")
    const result = await recoverInterruptedRestore(link, value)
    expect(result).toMatchObject({ ok: true, restored: false })
    await unchanged(value.root)
  })
  it("with no marker left there is nothing to do but restart", async () => {
    const value = await fixture()
    const result = await recoverInterruptedRestore(value.root, value)
    expect(result).toEqual({ ok: true, restored: false })
    await unchanged(value.root)
    expect(value.restarted).toBe(1)
  })
  it("a core that could not be stopped leaves every file as it is", async () => {
    const value = await interrupted(["gdl_conf.db"])
    const result = await recoverInterruptedRestore(value.root, {
      ...value,
      stopCore: async () => {
        throw Error("exit was not confirmed")
      }
    })
    expect(result.ok).toBe(false)
    await expect(
      fs.lstat(path.join(value.root, "gdl_conf.db"))
    ).rejects.toMatchObject({ code: "ENOENT" })
  })
})

it("asynchronous actual closed event retains launch purpose; canceled unload retains handle and user warning", () => {
  const value = windows(),
    w = value.make()
  value.lifecycle.snapshot('{"revision":1,"instances":[1]}')
  w.close = () => w.closing({ preventDefault() {} })
  value.lifecycle.event("GAME_LAUNCHED|1|1|closeWindow")
  expect(value.current).toBe(w)
  expect(value.lifecycle.keepAliveWithoutWindows()).toBe(true)
  w.destroy()
  expect(value.current).toBeNull()
  expect(value.lifecycle.keepAliveWithoutWindows()).toBe(true)
  const other = windows(),
    canceled = other.make()
  other.lifecycle.snapshot('{"revision":1,"instances":[1]}')
  canceled.close = () => canceled.closing({ preventDefault() {} })
  other.lifecycle.event("GAME_LAUNCHED|1|1|closeWindow")
  other.lifecycle.cancelLaunchClose(canceled)
  expect(other.current).toBe(canceled)
  expect(other.lifecycle.keepAliveWithoutWindows()).toBe(false)
  other.lifecycle.close(canceled, { preventDefault() {} }, true)
  expect(canceled.warnings).toBe(1)
})

it("a new core session rejects old snapshots and owned actions", () => {
  const value = windows()
  const w = value.make()
  value.lifecycle.beginCore("old")
  value.lifecycle.snapshot('{"revision":10,"instances":[1]}', "old")
  value.lifecycle.beginCore("new")
  value.lifecycle.snapshot('{"revision":1,"instances":[2]}', "new")
  value.lifecycle.snapshot('{"revision":99,"instances":[]}', "old")
  value.lifecycle.event("GAME_LAUNCHED|1|1|closeWindow", "old")
  expect(value.lifecycle.gameRunning).toBe(true)
  expect(w.destroyed).toBe(false)
})

// These run the real restore and close code with inert windows and local files.
describe("restore namespace and close settlement", () => {
  async function absent() {
    const value = await fixture()
    for (const name of ["gdl_conf.db", "gdl_conf.db-wal", "gdl_conf.db-shm"])
      await fs.unlink(path.join(value.root, name))
    await fs.writeFile(value.snapshot, "complete snapshot")
    return value
  }
  it("absent-original partial-copy keeps intent and refuses actual startup guard", async () => {
    const value = await absent()
    const files = {
      ...fs,
      link: async () => {
        throw Object.assign(Error("unsupported link"), { code: "ENOTSUP" })
      },
      copyFile: async (from: string, to: string, flags?: number) => {
        if (from.endsWith("snapshot-staged.db")) {
          await fs.writeFile(to, "partial destination", { flag: "wx" })
          throw Object.assign(Error("entered copy failure"), { code: "EIO" })
        }
        return fs.copyFile(from, to, flags)
      }
    }
    const result = await restoreDatabaseSnapshot(value.root, value.snapshot, {
      ...value,
      files: files as typeof fs
    })
    await expect(assertDatabaseRestoreReady(value.root)).rejects.toThrow(
      "needs recovery"
    )
    expect(result.ok).toBe(false)
    expect(value.restarted).toBe(0)
    expect(result.ok ? "" : result.message).toContain("partial or foreign")
    expect(
      await fs.readFile(path.join(value.root, "gdl_conf.db"), "utf8")
    ).toBe("partial destination")
    expect(
      await fs.readFile(
        path.join(result.recoveryPath!, "snapshot-staged.db"),
        "utf8"
      )
    ).toBe("complete snapshot")
    expect(await fs.readFile(value.snapshot, "utf8")).toBe("complete snapshot")
  })
  it("healthy absent originals support linked and exclusive-copy restoration", async () => {
    for (const fallback of [false, true]) {
      const value = await absent()
      const files = fallback
        ? {
            ...fs,
            link: async () => {
              throw Object.assign(Error("unsupported"), { code: "ENOTSUP" })
            }
          }
        : fs
      const result = await restoreDatabaseSnapshot(value.root, value.snapshot, {
        ...value,
        files: files
      })
      expect(result.ok).toBe(true)
      expect(value.restarted).toBe(1)
      await assertDatabaseRestoreReady(value.root)
      expect(
        await fs.readFile(path.join(value.root, "gdl_conf.db"), "utf8")
      ).toBe("complete snapshot")
      for (const suffix of ["-wal", "-shm"])
        await expect(
          fs.lstat(path.join(value.root, "gdl_conf.db" + suffix))
        ).rejects.toMatchObject({ code: "ENOENT" })
    }
  })
  it("clean prepublication failure reconciles captured absence without blocking retry", async () => {
    const value = await absent()
    const files = {
      ...fs,
      link: async (from: string, to: string) => {
        if (from.endsWith("snapshot-staged.db"))
          throw Object.assign(Error("publish failed before entry"), {
            code: "EIO"
          })
        return fs.link(from, to)
      }
    }
    const result = await restoreDatabaseSnapshot(value.root, value.snapshot, {
      ...value,
      files: files as typeof fs
    })
    expect(result.ok).toBe(false)
    expect(value.restarted).toBe(0)
    await assertDatabaseRestoreReady(value.root)
    for (const name of ["gdl_conf.db", "gdl_conf.db-wal", "gdl_conf.db-shm"])
      await expect(fs.lstat(path.join(value.root, name))).rejects.toMatchObject(
        { code: "ENOENT" }
      )
    expect(
      await fs.readFile(
        path.join(result.recoveryPath!, "snapshot-staged.db"),
        "utf8"
      )
    ).toBe("complete snapshot")
  })
  it("newly occupied absent sidecar preserves rollback bytes and startup intent", async () => {
    const value = await fixture()
    await fs.writeFile(value.snapshot, "snapshot")
    await fs.unlink(path.join(value.root, "gdl_conf.db-wal"))
    const files = {
      ...fs,
      link: async (from: string, to: string) => {
        if (from.endsWith("snapshot-staged.db")) {
          await fs.writeFile(
            path.join(value.root, "gdl_conf.db-wal"),
            "foreign sidecar",
            { flag: "wx" }
          )
          throw Error("publication failed")
        }
        return fs.link(from, to)
      }
    }
    const result = await restoreDatabaseSnapshot(value.root, value.snapshot, {
      ...value,
      files: files as typeof fs
    })
    await expect(assertDatabaseRestoreReady(value.root)).rejects.toThrow(
      "needs recovery"
    )
    expect(result.ok).toBe(false)
    expect(value.restarted).toBe(0)
    expect(
      await fs.readFile(path.join(value.root, "gdl_conf.db"), "utf8")
    ).toBe("original")
    expect(
      await fs.readFile(path.join(value.root, "gdl_conf.db-wal"), "utf8")
    ).toBe("foreign sidecar")
  })
  it("changed unmoved original cannot retire intent after another file rolls back", async () => {
    const value = await fixture()
    await fs.writeFile(value.snapshot, "snapshot")
    const files = {
      ...fs,
      rename: async (from: string, to: string) => {
        if (from.endsWith("-wal")) {
          await fs.writeFile(from, "changed unmoved WAL")
          throw Error("move refused")
        }
        return fs.rename(from, to)
      }
    }
    const result = await restoreDatabaseSnapshot(value.root, value.snapshot, {
      ...value,
      files: files as typeof fs
    })
    await expect(assertDatabaseRestoreReady(value.root)).rejects.toThrow(
      "needs recovery"
    )
    expect(result.ok).toBe(false)
    expect(value.restarted).toBe(0)
    expect(
      await fs.readFile(path.join(value.root, "gdl_conf.db"), "utf8")
    ).toBe("original")
    expect(
      await fs.readFile(path.join(value.root, "gdl_conf.db-wal"), "utf8")
    ).toBe("changed unmoved WAL")
  })
  it("matching exit before delayed actual closed reopens once and retires purpose", () => {
    const value = windows(),
      w = value.make()
    w.close = () => w.closing({ preventDefault() {} })
    value.lifecycle.snapshot('{"revision":1,"instances":[1]}')
    value.lifecycle.event("GAME_LAUNCHED|1|7|closeWindow")
    value.lifecycle.snapshot('{"revision":2,"instances":[]}')
    value.lifecycle.event("GAME_CLOSED|1|7|closeWindow")
    value.lifecycle.event("GAME_CLOSED|1|7|closeWindow")
    w.destroy()
    expect(value.creates).toBe(2)
    expect(value.lifecycle.keepAliveWithoutWindows()).toBe(false)
    const replacement = value.current
    w.destroy()
    value.lifecycle.event("GAME_CLOSED|1|7|closeWindow")
    expect(value.creates).toBe(2)
    expect(value.current).toBe(replacement)
  })
  it("current replacement suppresses reopen and retires the completed close purpose", () => {
    const value = windows(),
      w = value.make()
    value.lifecycle.snapshot('{"revision":1,"instances":[1]}')
    value.lifecycle.event("GAME_LAUNCHED|1|7|closeWindow")
    const replacement = value.make()
    value.lifecycle.snapshot('{"revision":2,"instances":[]}')
    value.lifecycle.event("GAME_CLOSED|1|7|closeWindow")
    expect(value.lifecycle.keepAliveWithoutWindows()).toBe(false)
    expect(value.creates).toBe(2)
    w.destroy()
    expect(value.current).toBe(replacement)
  })
  it("delayed closure preserves replacement and quit/cancellation ownership", () => {
    for (const mode of ["replacement", "quit", "cancel"] as const) {
      const value = windows(),
        w = value.make()
      w.close = () => w.closing({ preventDefault() {} })
      value.lifecycle.snapshot('{"revision":1,"instances":[1]}')
      value.lifecycle.event("GAME_LAUNCHED|1|7|closeWindow")
      value.lifecycle.snapshot('{"revision":2,"instances":[]}')
      value.lifecycle.event("GAME_CLOSED|1|7|closeWindow")
      const replacement = mode === "replacement" ? value.make() : null
      if (mode === "quit") value.lifecycle.confirmQuit()
      if (mode === "cancel") value.lifecycle.cancelLaunchClose(w)
      if (mode !== "cancel") w.destroy()
      expect(value.creates).toBe(mode === "replacement" ? 2 : 1)
      expect(value.lifecycle.keepAliveWithoutWindows()).toBe(false)
      expect(value.current).toBe(mode === "cancel" ? w : replacement)
      expect(value.quits).toBe(mode === "quit" ? 1 : 0)
    }
  })
})

it("delayed actual closed before exit reopens once and retires purpose", () => {
  const value = windows(),
    w = value.make()
  w.close = () => w.closing({ preventDefault() {} })
  value.lifecycle.snapshot('{"revision":1,"instances":[1]}')
  value.lifecycle.event("GAME_LAUNCHED|1|7|closeWindow")
  w.destroy()
  expect(value.current).toBeNull()
  expect(value.lifecycle.keepAliveWithoutWindows()).toBe(true)
  value.lifecycle.snapshot('{"revision":2,"instances":[]}')
  value.lifecycle.event("GAME_CLOSED|1|7|closeWindow")
  expect(value.creates).toBe(2)
  expect(value.lifecycle.keepAliveWithoutWindows()).toBe(false)
  const replacement = value.current
  w.destroy()
  value.lifecycle.event("GAME_CLOSED|1|7|closeWindow")
  expect(value.creates).toBe(2)
  expect(value.current).toBe(replacement)
})
it("shared window close purposes preserve another owned game until its exit", () => {
  const value = windows(),
    w = value.make()
  w.close = () => w.closing({ preventDefault() {} })
  value.lifecycle.snapshot('{"revision":1,"instances":[1,2]}')
  value.lifecycle.event("GAME_LAUNCHED|1|7|closeWindow")
  value.lifecycle.event("GAME_LAUNCHED|2|8|closeWindow")
  value.lifecycle.snapshot('{"revision":2,"instances":[2]}')
  value.lifecycle.event("GAME_CLOSED|1|7|closeWindow")
  w.destroy()
  expect(value.creates).toBe(2)
  expect(value.lifecycle.gameRunning).toBe(true)
  expect(value.lifecycle.keepAliveWithoutWindows()).toBe(true)
  value.lifecycle.event("GAME_CLOSED|1|7|closeWindow")
  w.destroy()
  expect(value.creates).toBe(2)
  value.lifecycle.snapshot('{"revision":3,"instances":[]}')
  value.lifecycle.event("GAME_CLOSED|2|8|closeWindow")
  expect(value.creates).toBe(2)
  expect(value.lifecycle.keepAliveWithoutWindows()).toBe(false)
})
it("canceled close before exit retains warnings and never claims reopen purpose", () => {
  const value = windows(),
    w = value.make()
  w.close = () => w.closing({ preventDefault() {} })
  value.lifecycle.snapshot('{"revision":1,"instances":[1]}')
  value.lifecycle.event("GAME_LAUNCHED|1|7|closeWindow")
  value.lifecycle.cancelLaunchClose(w)
  w.close()
  expect(w.warnings).toBe(1)
  expect(value.current).toBe(w)
  expect(value.lifecycle.keepAliveWithoutWindows()).toBe(false)
  value.lifecycle.snapshot('{"revision":2,"instances":[]}')
  value.lifecycle.event("GAME_CLOSED|1|7|closeWindow")
  expect(value.creates).toBe(1)
  expect(value.current).toBe(w)
  expect(value.lifecycle.keepAliveWithoutWindows()).toBe(false)
})
describe("Startup error screen Restart", () => {
  it("awaits the restart, says when it failed outright and enables the button again", async () => {
    const button = { disabled: false, style: { opacity: "1" } },
      error = { textContent: "" }
    let finish!: (value: unknown) => void
    let fail!: (error: Error) => void
    const click = restartClick(
      button as any,
      error,
      () =>
        new Promise((resolve, reject) => {
          finish = resolve
          fail = reject
        })
    )
    const first = click()
    expect(button.disabled).toBe(true)
    // A second click while it runs starts nothing.
    await click()
    fail(new Error("Core exit was not confirmed after SIGKILL"))
    await first
    expect(error.textContent).toContain("could not restart")
    expect(button.disabled).toBe(false)

    // Keep GDLauncher open resolves: nothing to report.
    const second = click()
    expect(error.textContent).toBe("")
    finish({ status: "kept" })
    await second
    expect(error.textContent).toBe("")
    expect(button.disabled).toBe(false)
    expect(button.style.opacity).toBe("1")
  })
})
describe("a quit under way", () => {
  it("brings no window back when a Hide or Minimize game exits, until the quit is given up", () => {
    const value = windows(),
      w = value.make()
    value.lifecycle.event("GAME_LAUNCHED|1|1|minimizeWindow")
    value.lifecycle.event("GAME_LAUNCHED|2|2|hideWindow")
    value.lifecycle.event("GAME_LAUNCHED|3|3|minimizeWindow")
    expect(w.hidden).toBe(true)
    // Cmd+Q or X: the window is hidden while the quit waits on the core.
    value.lifecycle.quitStarted()
    // Not an approved quit: a revealed window still hides on close.
    expect(value.lifecycle.quitsOnClose(w, {}, 0)).toBe(true)
    value.lifecycle.event("GAME_CLOSED|1|1|minimizeWindow")
    value.lifecycle.event("GAME_CLOSED|2|2|hideWindow")
    expect(w.shown).toBe(0)
    expect(value.creates).toBe(1)
    // Keep GDLauncher open: a game exit restores the window again.
    value.lifecycle.quitFailed()
    value.lifecycle.event("GAME_CLOSED|3|3|minimizeWindow")
    expect(w.shown).toBe(1)
  })
  it("opens no window for a Close Window game that exits either", () => {
    const value = windows(),
      w = value.make()
    value.lifecycle.event("GAME_LAUNCHED|1|1|closeWindow")
    expect(w.destroyed).toBe(true)
    value.lifecycle.quitStarted()
    value.lifecycle.event("GAME_CLOSED|1|1|closeWindow")
    expect(value.creates).toBe(1)
    expect(value.current).toBeNull()
  })
})
