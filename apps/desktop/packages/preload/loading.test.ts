// @vitest-environment jsdom
import { it, expect, vi, beforeEach } from "vitest"
import path from "node:path"
import { RESET_CONFIRM_GUARD_MS } from "./resetButton"
import { backupDate } from "./restoreButton"
import { NO_NEWER_VERSION } from "./recoveryCases"
const bridge = vi.hoisted(() => ({
  api: {} as Record<string, any>,
  invoke: vi.fn(),
  on: vi.fn(),
  send: vi.fn()
}))
vi.mock("electron", () => ({
  contextBridge: {
    exposeInMainWorld: (name: string, value: any) => {
      bridge.api[name] = value
    }
  },
  ipcRenderer: { invoke: bridge.invoke, on: bridge.on, send: bridge.send }
}))
let clock = 0
/** Clicks the reset link, waits past the double-click guard and confirms. */
function confirmReset() {
  document.querySelector<HTMLButtonElement>("#reset-db-btn")!.click()
  clock += RESET_CONFIRM_GUARD_MS
  document.querySelector<HTMLButtonElement>("#reset-db-confirm-btn")!.click()
}
const resets = () =>
  bridge.invoke.mock.calls.filter((call) => call[0] === "deleteDbAndRestart")
    .length
async function ready() {
  clock = 0
  vi.spyOn(Date, "now").mockImplementation(() => clock)
  document.body.innerHTML = '<div id="appFatalCrash"></div>'
  vi.stubGlobal("__APP_VERSION__", "synthetic")
  bridge.invoke.mockReset()
  bridge.on.mockReset()
  bridge.send.mockReset()
  bridge.invoke.mockImplementation(async (name: string) =>
    name === "getRuntimePath"
      ? "/synthetic/runtime"
      : name === "getUpdateState"
        ? {
            state: "unsupported",
            revision: 1,
            error: { message: "controlled" }
          }
        : undefined
  )
  vi.resetModules()
  await import("./loading")
  await Promise.resolve()
}
beforeEach(ready)
const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
const text = (selector: string) =>
  document.querySelector(selector)?.textContent?.trim()
const linkIds = () =>
  [...document.querySelectorAll("[data-link]")].map((link) => link.id)
const reset = () => ({
  open: document.querySelector<HTMLButtonElement>("#reset-db-btn")!,
  panel: document.querySelector<HTMLElement>("#reset-db-panel")!,
  confirm: document.querySelector<HTMLButtonElement>("#reset-db-confirm-btn")!,
  cancel: document.querySelector<HTMLButtonElement>("#reset-db-cancel-btn")!
})
const button = (selector: string) =>
  document.querySelector<HTMLButtonElement>(selector)!
const DB_PATH = `/synthetic/runtime${path.sep}gdl_conf.db`
const BACKUP = {
  path: "/synthetic/runtime/gdl_conf.backup-stable.db",
  takenAt: 1763985600000
}
const RESTART = "A restart often fixes this."
const VERSION = "This version can't open your data"
const DOWNGRADE =
  "A newer GDLauncher changed it, and this version could not change it back."
const fatal =
  (moduleName: string, dbRecovery?: string, backup?: typeof BACKUP) => () =>
    bridge.api.fatalError("failure", moduleName, backup, dbRecovery)
const newer = () => bridge.api.backwardsMigrationError()
const UPDATE = "check-updates-btn"
const DISCORD = "discord-btn"
const RESET = "reset-db-btn"

// Every kind of failure reaches the DOM with its title and buttons.
it.each([
  [
    "core",
    fatal("CoreModule"),
    "GDLauncher couldn't start",
    RESTART,
    "restart-btn",
    [UPDATE, DISCORD, RESET]
  ],
  [
    "window",
    fatal("Window"),
    "GDLauncher stopped working",
    RESTART,
    "restart-btn",
    [UPDATE, DISCORD, RESET]
  ],
  [
    "unknown",
    fatal("CoreModule", "unknown"),
    "GDLauncher couldn't open its database",
    RESTART,
    "restart-btn",
    [UPDATE, DISCORD, RESET]
  ],
  [
    "locked",
    fatal("CoreModule", "locked"),
    "The database is in use",
    "Another program may be using it. Close it, then restart.",
    "restart-btn",
    [UPDATE, DISCORD]
  ],
  [
    "access",
    fatal("CoreModule", "access"),
    "GDLauncher can't reach its data",
    "Check that the folder is there and that you can write to it, then restart.",
    "restart-btn",
    [UPDATE, DISCORD]
  ],
  [
    "storage",
    fatal("CoreModule", "storage"),
    "The drive reported an error",
    "Check free space and that the drive is connected, then restart.",
    "restart-btn",
    [UPDATE, DISCORD]
  ],
  [
    "corruption",
    fatal("CoreModule", "corruption"),
    "The database is damaged",
    "A reset makes a new one and keeps the damaged file. Ask on Discord first if you want it checked.",
    DISCORD,
    ["restart-btn", UPDATE, RESET]
  ],
  [
    "interrupted restore",
    fatal("CoreModule", "interrupted_restore"),
    "A restore did not finish",
    "GDLauncher will not open the database until its files are back together.",
    "recover-restore-btn",
    ["restart-btn", UPDATE, DISCORD, RESET]
  ],
  [
    "version with a backup",
    fatal("CoreModule", "version", BACKUP),
    VERSION,
    "Another GDLauncher version changed it.",
    "restore-snapshot-btn",
    ["restart-btn", UPDATE, DISCORD, RESET]
  ],
  [
    "version without a backup",
    fatal("CoreModule", "version"),
    VERSION,
    "Another GDLauncher version changed it. Go back to that version.",
    UPDATE,
    [DISCORD, RESET]
  ],
  [
    "downgrade with a backup",
    fatal("CoreModule", "downgrade", BACKUP),
    VERSION,
    DOWNGRADE,
    "restore-snapshot-btn",
    ["restart-btn", UPDATE, DISCORD, RESET]
  ],
  [
    "downgrade without a backup",
    fatal("CoreModule", "downgrade"),
    VERSION,
    `${DOWNGRADE} Go back to the newer version.`,
    UPDATE,
    [DISCORD, RESET]
  ],
  [
    "newer database",
    newer,
    VERSION,
    "A newer GDLauncher changed it. Go back to that version to open it again.",
    UPDATE,
    [DISCORD, RESET]
  ]
] as const)(
  "a %s failure shows its headline, sentence, one primary button and its links",
  async (_, show, headline, sentence, primaryId, expectedLinks) => {
    await show()
    expect(text("#recovery-headline")).toBe(headline)
    expect(text("#recovery-sentence")).toBe(sentence)
    expect(
      [...document.querySelectorAll("[data-primary]")].map((e) => e.id)
    ).toEqual([primaryId])
    expect(linkIds()).toEqual(expectedLinks)
  }
)
it("the two entry points keep their own test id", async () => {
  const fatalScreen = '[data-testid="recovery-fatal-screen"]'
  const newerScreen = '[data-testid="recovery-backwards-migration-screen"]'
  await bridge.api.fatalError("failure", "CoreModule")
  expect(document.querySelectorAll(fatalScreen)).toHaveLength(1)
  expect(document.querySelector(newerScreen)).toBeNull()
  await ready()
  await newer()
  expect(document.querySelectorAll(newerScreen)).toHaveLength(1)
  expect(document.querySelector(fatalScreen)).toBeNull()
})
it("the footer names the version", async () => {
  await bridge.api.fatalError("failure", "CoreModule")
  expect(text("#recovery-version")).toBe("GDLauncher synthetic")
})
it("Restart relaunches whether it is the button or a link", async () => {
  await bridge.api.fatalError("failure", "CoreModule")
  expect(button("#restart-btn").dataset.testid).toBe("recovery-retry-button")
  expect(text("#restart-btn")).toBe("Restart GDLauncher")
  button("#restart-btn").click()
  expect(bridge.invoke).toHaveBeenCalledWith("relaunch")
  await settle()
  await ready()
  await bridge.api.fatalError("failure", "CoreModule", undefined, "corruption")
  expect(button("#restart-btn").hasAttribute("data-link")).toBe(true)
  expect(text("#restart-btn")).toBe("Restart")
  button("#restart-btn").click()
  expect(bridge.invoke).toHaveBeenCalledWith("relaunch")
})
it("a restart that fails says so under the button", async () => {
  await bridge.api.fatalError("failure", "CoreModule")
  bridge.invoke.mockRejectedValue(Error("controlled"))
  button("#restart-btn").click()
  await settle()
  const error = document.querySelector("#recovery-action-error")!
  expect(error.getAttribute("role")).toBe("alert")
  expect(error.textContent).toBe(
    "GDLauncher could not restart. Close it and open it again."
  )
  expect(button("#restart-btn").disabled).toBe(false)
})
it("the Restore button names the backup's day and says what is left out", async () => {
  await bridge.api.fatalError("failure", "CoreModule", BACKUP, "downgrade")
  expect(text("#restore-snapshot-btn")).toBe(
    `Restore the copy from ${backupDate(BACKUP.takenAt)}`
  )
  expect(document.body.textContent).toContain(
    "Sign-ins and settings changed since then are not included."
  )
})
it("dates the backup as day, short month and year in English, in the viewer's time zone", () => {
  // The day in this machine's time zone, written out by hand.
  const local = new Date(BACKUP.takenAt)
  const month = [
    "Jan",
    "Feb",
    "Mar",
    "Apr",
    "May",
    "Jun",
    "Jul",
    "Aug",
    "Sep",
    "Oct",
    "Nov",
    "Dec"
  ][local.getMonth()]
  expect(backupDate(BACKUP.takenAt)).toBe(
    `${local.getDate()} ${month} ${local.getFullYear()}`
  )
})
it("dates the backup in English whatever the system language", () => {
  const original = Date.prototype.toLocaleDateString
  // What a Russian system gives when no language is asked for.
  const spy = vi
    .spyOn(Date.prototype, "toLocaleDateString")
    .mockImplementation(function (this: Date, locales, options) {
      return original.call(this, locales ?? "ru-RU", options)
    })
  try {
    expect(backupDate(BACKUP.takenAt)).toMatch(/^\d{1,2} [A-Z][a-z]{2} \d{4}$/)
  } finally {
    spy.mockRestore()
  }
})
it("nothing is restored until Restore is pressed, and then once with the backup's path", async () => {
  await bridge.api.fatalError("failure", "CoreModule", BACKUP, "version")
  const restores = () =>
    bridge.invoke.mock.calls.filter(
      (call) => call[0] === "restoreDbSnapshotAndRestart"
    )
  await settle()
  expect(restores()).toEqual([])
  bridge.invoke.mockImplementation(() => new Promise(() => {}))
  const restore = button("#restore-snapshot-btn")
  restore.click()
  restore.click()
  await settle()
  expect(restores()).toEqual([["restoreDbSnapshotAndRestart", BACKUP.path]])
})
it("a refusal without a backup has no Restore", async () => {
  await bridge.api.fatalError("failure", "CoreModule", undefined, "version")
  expect(document.querySelector("#restore-snapshot-btn")).toBeNull()
  expect(document.body.textContent).not.toContain("Restore the copy")
})
it("an interrupted restore leads with Recover, which reports a refusal and allows a retry", async () => {
  await bridge.api.fatalError(
    "Database restore needs recovery",
    "CoreModule",
    undefined,
    "interrupted_restore"
  )
  expect(text("#recover-restore-btn")).toBe("Recover database")
  expect(text("#recovery-headline")).toContain("did not finish")
  bridge.invoke.mockImplementation(async () => ({
    ok: false,
    message: "Keep the files and ask for help"
  }))
  const recover = button("#recover-restore-btn")
  recover.click()
  await settle()
  expect(bridge.invoke).toHaveBeenCalledWith("recoverInterruptedDbRestore")
  expect(recover.disabled).toBe(false)
  expect(text("#recover-restore-btn")).toBe("Retry Recover")
  expect(text("#recovery-action-error")).toContain(
    "Keep the files and ask for help"
  )
})
it("Recover stays busy through the restart when it worked", async () => {
  await bridge.api.fatalError(
    "x",
    "CoreModule",
    undefined,
    "interrupted_restore"
  )
  bridge.invoke.mockImplementation(async () => ({ ok: true, restored: true }))
  const recover = button("#recover-restore-btn")
  recover.click()
  await settle()
  expect(recover.disabled).toBe(true)
})
it("no other failure offers Recover", async () => {
  await bridge.api.fatalError("x", "CoreModule", undefined, "corruption")
  expect(document.querySelector("#recover-restore-btn")).toBeNull()
})
it("Reset database shows the question in place of the case and resets only on the confirming button", async () => {
  await bridge.api.fatalError("failure", "CoreModule")
  const { open, panel, confirm, cancel } = reset()
  expect(panel.style.display).toBe("none")
  open.click()
  expect(resets()).toBe(0)
  expect(panel.style.display).toBe("flex")
  expect(
    document.querySelector<HTMLElement>("#recovery-case")!.style.display
  ).toBe("none")
  expect(panel.textContent).toContain("Reset the database?")
  expect(panel.textContent).toContain("kept for 30 days")
  cancel.click()
  expect(panel.style.display).toBe("none")
  clock += RESET_CONFIRM_GUARD_MS
  confirm.click()
  expect(resets()).toBe(0)
})
it.each([
  ["fatal", fatal("CoreModule")],
  ["newer-database", newer]
])(
  "the second click of a double click on Reset database cannot confirm (%s screen)",
  async (_, show) => {
    await show()
    const { open, confirm, cancel } = reset()
    bridge.invoke.mockReset()
    bridge.invoke.mockResolvedValue({ ok: true, recoveryPath: "/synthetic" })
    open.click()
    clock += RESET_CONFIRM_GUARD_MS - 1
    confirm.click()
    await settle()
    expect(resets()).toBe(0)
    clock += 1
    confirm.click()
    expect(confirm.textContent).toBe("Resetting...")
    expect(cancel.disabled).toBe(true)
    await settle()
    expect(resets()).toBe(1)
    // It worked: both stay busy until the restart.
    expect(confirm.disabled).toBe(true)
    expect(cancel.disabled).toBe(true)
    cancel.click()
    expect(reset().panel.style.display).toBe("flex")
  }
)
it.each([
  ["fatal", fatal("CoreModule")],
  ["newer-database", newer]
])(
  "a reset that fails says why and can be retried or cancelled (%s screen)",
  async (_, show) => {
    await show()
    const { confirm, cancel, panel } = reset()
    bridge.invoke.mockReset()
    bridge.invoke.mockResolvedValue({
      ok: false,
      message: "Retained <foreign> bytes; retry",
      recoveryPath: "/synthetic/backup"
    })
    confirmReset()
    await settle()
    expect(confirm.textContent).toBe("Retry Reset")
    expect(confirm.disabled).toBe(false)
    expect(cancel.disabled).toBe(false)
    expect(text("#reset-db-error")).toContain("Retained <foreign> bytes; retry")
    expect(document.querySelector("foreign")).toBeNull()
    bridge.invoke.mockResolvedValue({ ok: true, recoveryPath: "/synthetic" })
    confirm.click()
    await settle()
    expect(resets()).toBe(2)
    expect(confirm.disabled).toBe(true)
    expect(panel.style.display).toBe("flex")
  }
)
it("Cancel after a failed reset brings the case back", async () => {
  await bridge.api.fatalError("failure", "CoreModule")
  const { cancel, panel } = reset()
  bridge.invoke.mockRejectedValue(Error("controlled refusal"))
  confirmReset()
  await settle()
  expect(text("#reset-db-error")).toContain("Reset did not complete")
  cancel.click()
  expect(panel.style.display).toBe("none")
  expect(
    document.querySelector<HTMLElement>("#recovery-case")!.style.display
  ).not.toBe("none")
})
it.each(["locked", "access", "storage"])(
  "a %s database gets no reset",
  async (category) => {
    await bridge.api.fatalError("failure", "CoreModule", undefined, category)
    expect(document.querySelector("#reset-db-btn")).toBeNull()
    expect(document.querySelector("#reset-db-panel")).toBeNull()
    expect(document.body.textContent).not.toMatch(/reset/i)
  }
)
it("Get help on Discord opens the invite, as the button and as a link", async () => {
  await bridge.api.fatalError("failure", "CoreModule", undefined, "corruption")
  expect(button("#discord-btn").hasAttribute("data-primary")).toBe(true)
  button("#discord-btn").click()
  expect(bridge.invoke).toHaveBeenCalledWith(
    "openExternalLink",
    "https://discord.gdlauncher.com"
  )
  await ready()
  await bridge.api.fatalError("failure", "CoreModule")
  expect(button("#discord-btn").hasAttribute("data-link")).toBe(true)
  expect(text("#discord-btn")).toBe("Get help on Discord")
  button("#discord-btn").click()
  expect(bridge.invoke).toHaveBeenCalledWith(
    "openExternalLink",
    "https://discord.gdlauncher.com"
  )
})
it("Copy puts the version and the module above the log", async () => {
  const writeText = vi.fn(async () => {})
  vi.stubGlobal("navigator", { clipboard: { writeText } })
  await bridge.api.fatalError("line one", "Window")
  button("#copy-error-detail-btn").click()
  await settle()
  expect(writeText).toHaveBeenCalledWith(
    "GDLauncher synthetic (Window)\n\nline one"
  )
  expect(text("#copy-error-detail-btn")).toBe("Copied!")
})
it("Open folder opens the database's folder", async () => {
  await bridge.api.fatalError("failure", "CoreModule")
  await settle()
  expect(text("#recovery-db-path")).toBe(DB_PATH)
  expect(document.querySelector<HTMLElement>("#recovery-db-path")!.title).toBe(
    DB_PATH
  )
  const open = button("#open-db-folder-btn")
  expect(open.style.display).toBe("")
  open.click()
  expect(bridge.invoke).toHaveBeenCalledWith("openFolder", DB_PATH)
  await settle()
  expect(text("#open-db-folder-btn")).toBe("Opened!")
})
it("the newer-database screen shows the core's log lines", async () => {
  await bridge.api.backwardsMigrationError([
    { type: "error", message: "Database error: BACKWARDS_MIGRATION" }
  ])
  expect(text("#error-detail-content")).toContain(
    "Database error: BACKWARDS_MIGRATION"
  )
})

// Update, as the primary button and as a link.
const state = (revision: number, value: Record<string, unknown>) => ({
  revision,
  updateInfo: null,
  progress: 0,
  error: null,
  ...value
})
/** Main's update state as the screen is shown, and its answer to a check. */
function updater(initial: unknown, checked?: unknown) {
  bridge.invoke.mockImplementation(async (name: string) =>
    name === "getRuntimePath"
      ? "/synthetic/runtime"
      : name === "getUpdateState"
        ? initial
        : name === "checkForUpdatesFromRecovery"
          ? checked
          : undefined
  )
}
const pushed = (value: unknown) => {
  for (const [channel, listener] of bridge.on.mock.calls)
    if (channel === "gd-update-state-changed") listener({}, value)
}
const calls = (name: string) =>
  bridge.invoke.mock.calls.filter((call) => call[0] === name)
const downloading = () =>
  updater(state(1, { state: "idle" }), {
    status: "checking",
    currentState: state(2, {
      state: "downloading",
      updateInfo: { version: "2.1.0" },
      progress: 43.4
    })
  })
const downloaded = state(3, {
  state: "downloaded",
  updateInfo: { version: "2.1.0" },
  readyUpdate: { id: 7, version: "2.1.0" }
})
it("the update button checks by itself, shows the download and applies it on a click", async () => {
  downloading()
  await newer()
  await settle()
  const check = button("#check-updates-btn")
  expect(check.dataset.testid).toBe("recovery-check-updates-button")
  expect(calls("checkForUpdatesFromRecovery")).toHaveLength(1)
  expect(text("#check-updates-btn")).toBe("Downloading 2.1.0…")
  expect(check.disabled).toBe(true)
  expect(
    document.querySelector<HTMLElement>("#update-progress-container")!.style
      .display
  ).toBe("block")
  expect(
    document.querySelector<HTMLElement>("#update-progress-bar")!.style.width
  ).toBe("43%")
  // An older state arriving late changes nothing.
  pushed(state(1, { state: "idle" }))
  expect(text("#check-updates-btn")).toBe("Downloading 2.1.0…")
  pushed(downloaded)
  expect(text("#check-updates-btn")).toBe("Apply and restart")
  expect(check.disabled).toBe(false)
  check.click()
  await settle()
  expect(bridge.invoke).toHaveBeenCalledWith("installUpdate", 7)
  expect(calls("checkForUpdatesFromRecovery")).toHaveLength(1)
})
it("the update link does the same from a plain crash", async () => {
  downloading()
  await bridge.api.fatalError("failure", "CoreModule")
  await settle()
  const link = button("#check-updates-btn")
  expect(link.hasAttribute("data-link")).toBe(true)
  expect(calls("checkForUpdatesFromRecovery")).toHaveLength(1)
  expect(text("#check-updates-btn")).toBe("Downloading 2.1.0, 43 %")
  expect(link.disabled).toBe(true)
  pushed(downloaded)
  expect(text("#check-updates-btn")).toBe(
    "Update 2.1.0 is ready. Apply and restart"
  )
  link.click()
  await settle()
  expect(bridge.invoke).toHaveBeenCalledWith("installUpdate", 7)
})
it("the update button says what to do when the channel has nothing newer", async () => {
  updater(state(1, { state: "no-update" }), {
    status: "no-update",
    currentState: state(2, { state: "no-update" })
  })
  await newer()
  await settle()
  expect(text("#update-status-text")).toBe(NO_NEWER_VERSION)
  expect(
    document.querySelector("#update-status-text")!.getAttribute("data-testid")
  ).toBe("recovery-update-status")
  button("#check-updates-btn").click()
  await settle()
  expect(calls("checkForUpdatesFromRecovery")).toHaveLength(1)
})
it("a snapshot build shows no update link, and the sentence in place of the update button", async () => {
  updater(state(1, { state: "idle" }), { status: "snapshot-version" })
  await bridge.api.fatalError("failure", "CoreModule")
  await settle()
  expect(button("#check-updates-btn").style.display).toBe("none")
  await ready()
  updater(state(1, { state: "idle" }), { status: "snapshot-version" })
  await newer()
  await settle()
  expect(button("#check-updates-btn").style.display).toBe("none")
  expect(text("#update-status-text")).toBe(NO_NEWER_VERSION)
})
it("the screen leaves the update channel to main, which never downgrades from it", async () => {
  await bridge.api.fatalError("synthetic failure", "CoreModule")
  await settle()
  button("#check-updates-btn").click()
  await settle()
  const names = bridge.invoke.mock.calls.map((call) => call[0])
  expect(bridge.invoke).toHaveBeenCalledWith("checkForUpdatesFromRecovery")
  expect(names).not.toContain("checkForUpdates")
  expect(names).not.toContain("getSettings")
})

// What the screen must never do.
it("HTML in the log or in the database path is shown as text", async () => {
  bridge.invoke.mockImplementation(async (name) =>
    name === "getRuntimePath" ? "/x/<img src=x onerror=1>" : undefined
  )
  await bridge.api.fatalError("<img src=x onerror=1>", "CoreModule")
  await settle()
  expect(document.querySelector("#appFatalCrash img")).toBeNull()
  expect(text("#error-detail-content")).toBe("<img src=x onerror=1>")
  expect(text("#recovery-db-path")).toContain("<img src=x onerror=1>")
})
const listeners = () =>
  bridge.on.mock.calls.filter((call) => call[0] === "gd-update-state-changed")
    .length
it("a window error while a window error shows keeps the first screen as it is", async () => {
  await bridge.api.fatalError("first", "Window")
  bridge.invoke.mockImplementation(() => new Promise(() => {}))
  button("#restart-btn").click()
  expect(button("#restart-btn").disabled).toBe(true)
  await bridge.api.fatalError("second", "Window")
  expect(text("#recovery-headline")).toBe("GDLauncher stopped working")
  expect(text("#error-detail-content")).toBe("first")
  expect(button("#restart-btn").disabled).toBe(true)
  expect(listeners()).toBe(1)
})
it("a core failure replaces a window error, offers its backup and still follows the update", async () => {
  await bridge.api.fatalError("window", "Window")
  await bridge.api.fatalError("core", "CoreModule", BACKUP, "version")
  expect(document.querySelectorAll("#recovery-headline")).toHaveLength(1)
  expect(text("#recovery-headline")).toBe(VERSION)
  expect(document.querySelector("#restore-snapshot-btn")).not.toBeNull()
  await settle()
  expect(() =>
    pushed(
      state(9, {
        state: "downloaded",
        updateInfo: { version: "2.1.0" },
        readyUpdate: { id: 3, version: "2.1.0" }
      })
    )
  ).not.toThrow()
  expect(text("#check-updates-btn")).toBe(
    "Update 2.1.0 is ready. Apply and restart"
  )
})
it("a window error never replaces a core failure", async () => {
  await bridge.api.fatalError("core", "CoreModule")
  await bridge.api.fatalError("window", "Window")
  expect(text("#recovery-headline")).toBe("GDLauncher couldn't start")
  expect(text("#error-detail-content")).toBe("core")
})
it("a second core failure keeps the first screen", async () => {
  await bridge.api.fatalError("first", "CoreModule")
  await bridge.api.fatalError("second", "CoreModule", BACKUP, "version")
  await newer()
  expect(text("#recovery-headline")).toBe("GDLauncher couldn't start")
  expect(text("#error-detail-content")).toBe("first")
  expect(document.querySelector("#restore-snapshot-btn")).toBeNull()
  expect(listeners()).toBe(1)
})
it("an error that is neither text nor log lines is still shown", async () => {
  await bridge.api.fatalError(new Error("boom") as any, "CoreModule")
  expect(text("#error-detail-content")).toBe("Error: boom")
  await ready()
  await bridge.api.fatalError(undefined as any, "CoreModule")
  expect(text("#recovery-headline")).toBe("GDLauncher couldn't start")
})
it("the screen shows at once when main never names the data folder", async () => {
  bridge.invoke.mockImplementation((name) =>
    name === "getRuntimePath" ? new Promise(() => {}) : Promise.resolve()
  )
  void bridge.api.fatalError("failure", "CoreModule")
  await settle()
  expect(text("#recovery-headline")).toBe("GDLauncher couldn't start")
  expect(
    document.querySelector<HTMLElement>("#open-db-folder-btn")!.style.display
  ).toBe("none")
})
it("a rejected data folder read leaves the path empty and the screen working", async () => {
  bridge.invoke.mockImplementation((name) =>
    name === "getRuntimePath"
      ? Promise.reject(Error("controlled"))
      : Promise.resolve()
  )
  await bridge.api.fatalError("failure", "CoreModule")
  await settle()
  expect(text("#recovery-db-path")).toBe("")
  expect(button("#open-db-folder-btn").style.display).toBe("none")
  button("#restart-btn").click()
  expect(bridge.invoke).toHaveBeenCalledWith("relaunch")
})

// The log, one record per line.
it("draws each log record on its own line and marks the errors", async () => {
  const writeText = vi.fn(async () => {})
  vi.stubGlobal("navigator", { clipboard: { writeText } })
  await bridge.api.fatalError(
    [
      { type: "info", message: "Opening database" },
      { type: "error", message: "<b>refused</b>" }
    ],
    "CoreModule"
  )
  const log = document.querySelector("#error-detail-content")!
  expect(log.textContent).toBe("Opening database\n<b>refused</b>")
  expect(log.querySelector("b")).toBeNull()
  const [info, error] = [...log.querySelectorAll("span")]
  expect(info.classList.contains("rs-err")).toBe(false)
  expect(error.classList.contains("rs-err")).toBe(true)
  button("#copy-error-detail-btn").click()
  await settle()
  expect(writeText).toHaveBeenCalledWith(
    "GDLauncher synthetic (CoreModule)\n\nOpening database\n<b>refused</b>"
  )
})
it("Copy says so when the clipboard refuses, then reads Copy again", async () => {
  vi.stubGlobal("navigator", {
    clipboard: { writeText: () => Promise.reject(Error("denied")) }
  })
  await bridge.api.fatalError("failure", "CoreModule")
  vi.useFakeTimers({ toFake: ["setTimeout"] })
  try {
    button("#copy-error-detail-btn").click()
    await vi.advanceTimersByTimeAsync(0)
    expect(text("#copy-error-detail-btn")).toBe("Could not copy")
    await vi.advanceTimersByTimeAsync(2000)
    expect(text("#copy-error-detail-btn")).toBe("Copy")
  } finally {
    vi.useRealTimers()
  }
})
it("the stylesheet sits beside the screen, not inside it", async () => {
  await bridge.api.fatalError("failure", "CoreModule")
  const root = document.querySelector("#appFatalCrash")!
  expect(root.firstElementChild!.tagName).toBe("STYLE")
  const screen = document.querySelector(
    '[data-testid="recovery-fatal-screen"]'
  )!
  expect(screen.parentElement).toBe(root)
  expect(screen.querySelector("style")).toBeNull()
  expect(screen.textContent).not.toContain("{")
})

// Restore that fails.
it("a failed Restore says why under the button and can be retried", async () => {
  await bridge.api.fatalError("failure", "CoreModule", BACKUP, "version")
  bridge.invoke.mockImplementation(async (name: string) =>
    name === "restoreDbSnapshotAndRestart"
      ? { ok: false, message: "<i>This copy can't be restored.</i>" }
      : undefined
  )
  const restore = button("#restore-snapshot-btn")
  restore.click()
  await settle()
  expect(text("#recovery-action-error")).toBe(
    "<i>This copy can't be restored.</i>"
  )
  expect(document.querySelector("#recovery-action-error i")).toBeNull()
  expect(text("#restore-snapshot-btn")).toBe("Retry Restore")
  expect(restore.querySelector("svg")).not.toBeNull()
  expect(restore.disabled).toBe(false)
  restore.click()
  await settle()
  expect(calls("restoreDbSnapshotAndRestart")).toHaveLength(2)
})

// A failed install, from the update link.
it("a failed install from the update link says why under the button until the update changes", async () => {
  updater(downloaded)
  await bridge.api.fatalError("failure", "CoreModule")
  await settle()
  bridge.invoke.mockImplementation(async (name: string) => {
    if (name === "installUpdate") throw Error("disk full")
  })
  button("#check-updates-btn").click()
  await settle()
  expect(text("#check-updates-btn")).toBe(
    "The update could not be installed. Retry"
  )
  expect(text("#recovery-action-error")).toBe("disk full")
  pushed(state(5, { state: "no-update" }))
  expect(text("#recovery-action-error")).toBe("")
})
it("an update that changes does not wipe a Restore error", async () => {
  updater(downloaded)
  await bridge.api.fatalError("failure", "CoreModule", BACKUP, "version")
  await settle()
  bridge.invoke.mockImplementation(async (name: string) => {
    if (name === "installUpdate") throw Error("disk full")
    if (name === "restoreDbSnapshotAndRestart")
      return { ok: false, message: "restore refused" }
  })
  button("#check-updates-btn").click()
  await settle()
  expect(text("#recovery-action-error")).toBe("disk full")
  button("#restore-snapshot-btn").click()
  await settle()
  expect(text("#recovery-action-error")).toBe("restore refused")
  pushed(state(5, { state: "no-update" }))
  pushed(state(6, { state: "checking" }))
  expect(text("#recovery-action-error")).toBe("restore refused")
})

// Keyboard.
it("the screen takes the focus, not its primary button", async () => {
  await bridge.api.fatalError("failure", "CoreModule", BACKUP, "version")
  const screen = document.querySelector<HTMLElement>("[data-recovery-screen]")!
  expect(screen.tabIndex).toBe(-1)
  expect(document.activeElement).toBe(screen)
})
it("the reset question takes the focus to Cancel, and Cancel gives it back", async () => {
  await bridge.api.fatalError("failure", "CoreModule")
  const { open, cancel } = reset()
  open.click()
  expect(document.activeElement).toBe(cancel)
  cancel.click()
  expect(document.activeElement).toBe(open)
})

// Nothing on screen is never an outcome.
it("the log is still readable when the screen cannot be drawn", async () => {
  vi.doMock("./recoveryScreen", () => ({
    showRecoveryScreen: () => {
      throw Error("controlled")
    }
  }))
  vi.spyOn(console, "error").mockImplementation(() => {})
  try {
    await ready()
    await bridge.api.fatalError(
      [
        { type: "info", message: "first line" },
        { type: "error", message: "<b>second</b>" }
      ],
      "CoreModule"
    )
    const root = document.querySelector("#appFatalCrash")!
    expect(root.textContent).toContain("GDLauncher couldn't start")
    expect(root.querySelector("pre")!.textContent).toBe(
      "first line\n<b>second</b>"
    )
    expect(root.querySelector("b")).toBeNull()
  } finally {
    vi.doUnmock("./recoveryScreen")
  }
})
it("a log that holds something unreadable is still shown when the screen cannot be drawn", async () => {
  vi.doMock("./recoveryScreen", () => ({
    showRecoveryScreen: () => {
      throw Error("controlled")
    }
  }))
  vi.spyOn(console, "error").mockImplementation(() => {})
  try {
    await ready()
    expect(() =>
      bridge.api.fatalError(
        [null, { type: "info", message: "readable" }, 7] as any,
        "CoreModule"
      )
    ).not.toThrow()
    expect(document.querySelector("#appFatalCrash pre")!.textContent).toBe(
      "null\nreadable\n7"
    )
  } finally {
    vi.doUnmock("./recoveryScreen")
  }
})
it("an error that arrives before the page is ready is shown once it is", async () => {
  document.body.innerHTML = ""
  expect(() => bridge.api.fatalError("early", "Window")).not.toThrow()
  document.body.innerHTML = '<div id="appFatalCrash"></div>'
  document.dispatchEvent(new Event("DOMContentLoaded"))
  expect(text("#recovery-headline")).toBe("GDLauncher stopped working")
  expect(text("#error-detail-content")).toBe("early")
})
