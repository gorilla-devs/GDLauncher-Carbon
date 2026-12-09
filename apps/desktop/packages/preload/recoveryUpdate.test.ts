// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import {
  followRecoveryUpdate,
  updateButtonView,
  updateLinkView,
  type UpdateView
} from "./recoveryUpdate"
import { NO_NEWER_VERSION } from "./recoveryCases"

const info = (version: string, downloadUrl: string | null = null) => ({
  version,
  downloadUrl
})
const data = (revision: number, state: string, extra: object = {}) => ({
  revision,
  state,
  updateInfo: null,
  progress: 0,
  error: null,
  ...extra
})

afterEach(() => {
  vi.restoreAllMocks()
})

function setup(invoke: (name: string, ...args: any[]) => Promise<any>) {
  let pushed: (event: unknown, state: any) => void = () => {}
  const ipc = {
    invoke: vi.fn(invoke),
    on: vi.fn((_: string, listener: any) => {
      pushed = listener
    })
  }
  const views: UpdateView[] = []
  return {
    ipc,
    views,
    push: (state: any) => pushed({}, state),
    follow: () =>
      followRecoveryUpdate({ ipc: ipc as any, show: (v) => views.push(v) })
  }
}

it("checks by itself when nothing was checked, and reports the download", async () => {
  const t = setup(async (name) =>
    name === "getUpdateState"
      ? data(1, "idle")
      : {
          status: "checking",
          currentState: data(2, "downloading", {
            updateInfo: info("2.1.0"),
            progress: 43.4
          })
        }
  )
  await t.follow().ready
  expect(t.views).toEqual([
    { state: "checking" },
    { state: "downloading", version: "2.1.0", percent: 43.4 }
  ])
})

it("ignores a state older than the one shown", async () => {
  const t = setup(async () => data(2, "no-update"))
  await t.follow().ready
  t.push(data(1, "error", { error: { message: "late" } }))
  expect(t.views).toEqual([{ state: "no-update" }])
})

it("a click on a ready update installs it", async () => {
  const t = setup(async (name) =>
    name === "getUpdateState"
      ? data(1, "downloaded", { readyUpdate: { id: 7, version: "2.1.0" } })
      : undefined
  )
  const { click, ready } = t.follow()
  await ready
  expect(t.views).toEqual([{ state: "ready", version: "2.1.0" }])
  await click()
  expect(t.ipc.invoke).toHaveBeenCalledWith("installUpdate", 7)
})

it("a click after a failed install installs again", async () => {
  const t = setup(async (name) => {
    if (name === "getUpdateState")
      return data(1, "downloaded", { readyUpdate: { id: 7, version: "2.1.0" } })
    throw Error("disk full")
  })
  const { click, ready } = t.follow()
  await ready
  await click()
  expect(t.views.at(-1)).toEqual({
    state: "error",
    kind: "install",
    message: "disk full"
  })
  await click()
  expect(
    t.ipc.invoke.mock.calls.filter((c) => c[0] === "installUpdate")
  ).toEqual([
    ["installUpdate", 7],
    ["installUpdate", 7]
  ])
})

it("a click on the manual update copies the download link", async () => {
  const writeText = vi.fn(async () => {})
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText },
    configurable: true
  })
  const t = setup(async () =>
    data(1, "manual-update", { updateInfo: info("2.1.0", "https://x/dl") })
  )
  const { click, ready } = t.follow()
  await ready
  expect(t.views).toEqual([{ state: "manual-update", version: "2.1.0" }])
  await click()
  expect(writeText).toHaveBeenCalledWith("https://x/dl")
})

it("a click on an error or no-update checks again", async () => {
  const t = setup(async (name) =>
    name === "getUpdateState"
      ? data(1, "error", { error: { message: "offline" } })
      : { status: "no-update", currentState: data(2, "no-update") }
  )
  const { click, ready } = t.follow()
  await ready
  expect(t.views).toEqual([
    { state: "error", kind: "check", message: "offline" }
  ])
  await click()
  expect(t.views.slice(1)).toEqual([
    { state: "checking" },
    { state: "no-update" }
  ])
})

it("a snapshot build is reported as such, and a click checks again", async () => {
  const t = setup(async (name) =>
    name === "getUpdateState"
      ? data(1, "idle")
      : { status: "snapshot-version", currentState: data(1, "idle") }
  )
  const { click, ready } = t.follow()
  await ready
  expect(t.views.at(-1)).toEqual({ state: "snapshot" })
  await click()
  expect(t.views.slice(-2)).toEqual([
    { state: "checking" },
    { state: "snapshot" }
  ])
})

it("a rejected state read is an error view, not a throw", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {})
  const ipc = {
    invoke: vi.fn().mockRejectedValue(Error("controlled")),
    on: vi.fn()
  }
  const show = vi.fn()
  await followRecoveryUpdate({ ipc: ipc as any, show }).ready
  expect(show).toHaveBeenLastCalledWith({
    state: "error",
    kind: "check",
    message: "Failed to check for updates"
  })
})

it("a rejected check is an error view, not a throw", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {})
  const t = setup(async (name) => {
    if (name === "getUpdateState") return data(1, "idle")
    throw Error("controlled")
  })
  await t.follow().ready
  expect(t.views.at(-1)).toEqual({
    state: "error",
    kind: "check",
    message: "Failed to check for updates"
  })
})

it("main's unsupported state is a failed check", async () => {
  const t = setup(async () =>
    data(1, "unsupported", { error: { message: "Not on this system" } })
  )
  await t.follow().ready
  t.push(data(2, "unsupported"))
  expect(t.views).toEqual([
    { state: "error", kind: "check", message: "Not on this system" },
    { state: "error", kind: "check", message: "Update check failed" }
  ])
})

it("a ready update that arrives with an error state is installed by a click", async () => {
  const t = setup(async (name) =>
    name === "getUpdateState"
      ? data(1, "error", {
          error: { message: "offline" },
          readyUpdate: { id: 9, version: "2.1.0" }
        })
      : undefined
  )
  const { click, ready } = t.follow()
  await ready
  expect(t.views).toEqual([
    { state: "error", kind: "check", message: "offline" }
  ])
  await click()
  expect(t.ipc.invoke).toHaveBeenCalledWith("installUpdate", 9)
  expect(t.ipc.invoke).not.toHaveBeenCalledWith("checkForUpdatesFromRecovery")
})

it("a state with the revision already shown is ignored", async () => {
  const t = setup(async () => data(2, "no-update"))
  await t.follow().ready
  t.push(data(2, "error", { error: { message: "same revision" } }))
  expect(t.views).toEqual([{ state: "no-update" }])
})

it("a manual update whose link cannot be copied stays as it is", async () => {
  const writeText = vi.fn(async () => {
    throw Error("denied")
  })
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText },
    configurable: true
  })
  vi.spyOn(console, "error").mockImplementation(() => {})
  const t = setup(async () =>
    data(1, "manual-update", { updateInfo: info("2.1.0", "https://x/dl") })
  )
  const { click, ready } = t.follow()
  await ready
  await expect(click()).resolves.toBeUndefined()
  expect(writeText).toHaveBeenCalledWith("https://x/dl")
  expect(t.views).toEqual([{ state: "manual-update", version: "2.1.0" }])
})

it("a click before main has answered still checks for updates", async () => {
  const t = setup(async (name) =>
    name === "getUpdateState"
      ? new Promise(() => {})
      : { status: "no-update", currentState: data(2, "no-update") }
  )
  const { click } = t.follow()
  await click()
  expect(t.ipc.invoke).toHaveBeenCalledWith("checkForUpdatesFromRecovery")
  expect(t.views.at(-1)).toEqual({ state: "no-update" })
})

const rows: {
  name: string
  view: UpdateView
  button: {
    text: string
    disabled: boolean
    status: string
    bar?: string
    background?: string
    hidden?: boolean
  }
  link: { text: string; disabled: boolean; title?: string; hidden?: boolean }
}[] = [
  {
    name: "idle",
    view: { state: "idle" },
    button: { text: "Check for updates", disabled: false, status: "" },
    link: { text: "Check for updates", disabled: false }
  },
  {
    name: "checking",
    view: { state: "checking" },
    button: { text: "Checking…", disabled: true, status: "" },
    link: { text: "Checking for updates…", disabled: true }
  },
  {
    name: "downloading",
    view: { state: "downloading", version: "2.1.0", percent: 43.4 },
    button: {
      text: "Downloading 2.1.0…",
      disabled: true,
      status: "",
      bar: "43%"
    },
    link: { text: "Downloading 2.1.0, 43 %", disabled: true }
  },
  {
    name: "ready",
    view: { state: "ready", version: "2.1.0" },
    button: {
      text: "Apply and restart",
      disabled: false,
      status: "Update 2.1.0 is ready.",
      background: "rgb(var(--green-500))"
    },
    link: {
      text: "Update 2.1.0 is ready. Apply and restart",
      disabled: false
    }
  },
  {
    name: "no-update",
    view: { state: "no-update" },
    button: {
      text: "Check for updates",
      disabled: false,
      status: NO_NEWER_VERSION
    },
    link: { text: "No update found", disabled: false }
  },
  {
    name: "manual-update",
    view: { state: "manual-update", version: "2.1.0" },
    button: {
      text: "Copy link",
      disabled: false,
      status: "Update 2.1.0 is available."
    },
    link: {
      text: "Update 2.1.0 is available. Copy download link",
      disabled: false
    }
  },
  {
    name: "error",
    view: { state: "error", kind: "check", message: "offline" },
    button: { text: "Retry", disabled: false, status: "offline" },
    link: { text: "Update check failed", disabled: false, title: "offline" }
  },
  {
    name: "snapshot",
    view: { state: "snapshot" },
    button: {
      text: "",
      disabled: false,
      status: NO_NEWER_VERSION,
      hidden: true
    },
    link: { text: "", disabled: false, hidden: true }
  }
]

let button: HTMLButtonElement
let status: HTMLElement
let progress: HTMLElement
let bar: HTMLElement
let link: HTMLButtonElement
beforeEach(() => {
  button = document.createElement("button")
  status = document.createElement("span")
  progress = document.createElement("div")
  bar = document.createElement("div")
  link = document.createElement("button")
})

it.each(rows)("the button shows $name", ({ view, button: want }) => {
  const show = updateButtonView({ button, status, progress, bar })
  show({ state: "downloading", percent: 5 })
  show(view)
  if (want.hidden) {
    expect(button.style.display).toBe("none")
  } else {
    expect(button.style.display).toBe("")
    expect(button.textContent).toBe(want.text)
    expect(button.disabled).toBe(want.disabled)
    expect(button.style.opacity).toBe(want.disabled ? "0.6" : "1")
    expect(button.style.background).toBe(
      want.background ?? "rgb(var(--primary-500))"
    )
  }
  expect(status.textContent).toBe(want.status)
  if (want.bar) {
    expect(progress.style.display).toBe("block")
    expect(bar.style.width).toBe(want.bar)
  } else {
    expect(progress.style.display).toBe("none")
  }
})

it.each(rows)("the link shows $name", ({ view, link: want }) => {
  const show = updateLinkView(link)
  show({ state: "error", kind: "check", message: "stale" })
  show(view)
  expect(link.dataset.state).toBe(view.state)
  if (want.hidden) {
    expect(link.style.display).toBe("none")
    return
  }
  expect(link.style.display).toBe("")
  expect(link.textContent).toBe(want.text)
  expect(link.disabled).toBe(want.disabled)
  expect(link.style.opacity).toBe(want.disabled ? "0.6" : "1")
  expect(link.title).toBe(want.title ?? "")
})

it("the link says a failed install in words and hands the reason to the screen", () => {
  const report = vi.fn()
  const show = updateLinkView(link, report)
  show({ state: "error", kind: "install", message: "disk full" })
  expect(link.textContent).toBe("The update could not be installed. Retry")
  expect(link.disabled).toBe(false)
  expect(link.title).toBe("")
  expect(report.mock.calls).toEqual([["disk full"]])
  show({ state: "checking" })
  show({ state: "no-update" })
  expect(report.mock.calls).toEqual([["disk full"], [""]])
})

it("a failed check on the link reports nothing to the screen", () => {
  const report = vi.fn()
  const show = updateLinkView(link, report)
  show({ state: "error", kind: "check", message: "offline" })
  show({ state: "idle" })
  expect(report).not.toHaveBeenCalled()
  expect(link.textContent).toBe("Check for updates")
})

it("the button shows a failed install as Retry with the reason", () => {
  updateButtonView({ button, status, progress, bar })({
    state: "error",
    kind: "install",
    message: "disk full"
  })
  expect(button.textContent).toBe("Retry")
  expect(status.textContent).toBe("disk full")
})

it("an update whose version main did not give is still named", () => {
  updateButtonView({ button, status, progress, bar })({
    state: "downloading",
    percent: 10
  })
  expect(button.textContent).toBe("Downloading update…")
  updateLinkView(link)({ state: "ready" })
  expect(link.textContent).toBe("The update is ready. Apply and restart")
})

it("the presenters only set properties on their elements", () => {
  const stand = () => ({ textContent: "", disabled: false, style: {} as any })
  const l = { ...stand(), title: "", dataset: {} as any }
  const b = stand()
  const show = updateButtonView({
    button: b as any,
    status: stand() as any,
    progress: stand() as any,
    bar: stand() as any
  })
  for (const row of rows) {
    show(row.view)
    updateLinkView(l as any)(row.view)
  }
  expect(l.dataset.state).toBe("snapshot")
})
