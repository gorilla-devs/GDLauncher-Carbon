import { afterEach, expect, it, vi } from "vitest"
import { render } from "solid-js/web"
import { toast, Toaster } from "somoto"
import { createUpdaterController } from "../../../main/utils/updaterController"
vi.mock("@gd/ui", async () => ({
  toast: (await import("somoto")).toast,
  Progress: () => <span />
}))
vi.mock("@gd/i18n", () => ({
  i18n: { language: "english", on: vi.fn(), t: (key: string) => key }
}))
vi.mock("./rspcClient", () => ({
  rspc: {
    createQuery: () => {
      throw Error("No transport/query admitted")
    }
  }
}))
// GDLauncher checks for updates by itself at launch and every 30 minutes.
// With no connection that check fails, and nothing the person asked for went
// wrong: it stays quiet and the next one tries again. A check they asked for
// answers them.
let renderer: typeof import("./updater") | undefined,
  listener: ((_: unknown, state: any) => void) | undefined
const disposers: (() => void)[] = []
let offset = 0
const flush = async () => {
  for (let i = 0; i < 40; i++) await Promise.resolve()
}
afterEach(async () => {
  listener?.(null, {
    revision: offset + 999,
    state: "no-update",
    updateInfo: null,
    progress: 0,
    error: null
  })
  await flush()
  disposers.splice(0).forEach((d) => d())
  toast.dismiss()
  offset += 1000
  vi.useRealTimers()
  vi.unstubAllGlobals()
  document.body.textContent = ""
})
const UPDATE = {
  version: "2.0.0",
  files: [{ url: "fixture.zip", sha512: "2.0.0" }],
  releaseDate: "2026-10-01"
}
type Events = Record<string, (...args: any[]) => void>
/** What the release server answers a check with. */
type Server = (events: Events) => void | Promise<void>
/** The way electron-updater reports a release server it cannot reach. */
const unreachable: Server = (events) => {
  const error = new Error("net::ERR_INTERNET_DISCONNECTED")
  events.error(error)
  throw error
}
const hasUpdate: Server = (events) => {
  events["update-available"](UPDATE)
  events["update-downloaded"]()
}
/** A release server that takes its time. */
const slow: Server = () => new Promise(() => {})
/** An update is found, and its download breaks. */
const brokenDownload: Server = (events) => {
  events["update-available"](UPDATE)
  events.error(new Error("net::ERR_CONNECTION_RESET"))
}
async function fixture(server: Server) {
  vi.useFakeTimers()
  vi.stubGlobal("__APP_VERSION__", "1.0.0")
  const events: Events = {}
  const controller = createUpdaterController({
    version: "1.0.0",
    artifact: () => null,
    manual: async () => ({ noUpdate: true }),
    prepareShutdown: async () => {},
    isDownloaded: () => true,
    broadcast: (state: any) =>
      listener?.(null, { ...state, revision: state.revision + offset }),
    updater: {
      channel: null,
      allowPrerelease: false,
      allowDowngrade: false,
      on: (event: string, callback: any) => {
        events[event] = callback
      },
      checkForUpdates: async () => {
        await server(events)
        return {}
      },
      quitAndInstall: () => {}
    }
  } as any)
  const answered = (result: any) => ({
    ...result,
    currentState: {
      ...result.currentState,
      revision: result.currentState.revision + offset
    }
  })
  Object.assign(window, {
    getCurrentOS: async () => ({ supportsAutoUpdate: true }),
    getUpdateState: async () => ({
      ...controller.getState(),
      revision: controller.getState().revision + offset
    }),
    onUpdateStateChanged: (cb: any) => {
      listener = cb
    },
    checkForUpdates: async (channel: any) =>
      answered(await controller.check(channel)),
    installUpdate: (id?: number) => controller.install(id)
  })
  renderer ??= await import("./updater")
  const container = document.createElement("div")
  document.body.append(container)
  disposers.push(render(() => <Toaster />, container))
  await flush()
  const settle = async () => {
    await vi.advanceTimersByTimeAsync(1000)
    await flush()
  }
  return {
    /** The notices on screen, without one that is closing. */
    notices: () =>
      [...container.querySelectorAll("[data-somoto-toast]")]
        .filter((node) => node.getAttribute("data-removed") !== "true")
        .map((node) => node.textContent ?? ""),
    /** The check GDLauncher makes by itself, at launch and on its timer. */
    automaticCheck: async () => {
      await window.checkForUpdates("stable")
      await settle()
    },
    /** Check for Updates pressed in the settings. */
    askedCheck: async () => {
      await renderer!.manualCheckForUpdates("stable")
      await settle()
    },
    serve: (next: Server) => {
      server = next
    },
    press: async (label: string) => {
      const button = [...container.querySelectorAll("button")].find(
        (node) => node.textContent === label
      )
      if (!button) throw new Error(`no button "${label}"`)
      button.click()
      await settle()
    }
  }
}

it("an automatic check that cannot reach the release server says nothing", async () => {
  const f = await fixture(unreachable)
  await f.automaticCheck()
  expect(f.notices()).toEqual([])
})
it("the automatic check after a failed one finds the update and announces it", async () => {
  const f = await fixture(unreachable)
  await f.automaticCheck()
  f.serve(hasUpdate)
  await f.automaticCheck()
  expect(f.notices()).toHaveLength(1)
  expect(f.notices()[0]).toContain("app:_trn_update_ready")
})
it("a check the person asked for that fails says the check failed, with Retry", async () => {
  const f = await fixture(unreachable)
  await f.askedCheck()
  expect(f.notices()).toHaveLength(1)
  expect(f.notices()[0]).toContain("app:_trn_update_check_failed")
  expect(f.notices()[0]).toContain("app:_trn_update_check_error_description")
  expect(f.notices()[0]).toContain("general:_trn_retry")
  // Nothing was downloaded or installed, so nothing says an update failed.
  expect(f.notices()[0]).not.toContain("app:_trn_update_failed")
})
it("a download that breaks is still said when an automatic check started it", async () => {
  const f = await fixture(brokenDownload)
  await f.automaticCheck()
  expect(f.notices()).toHaveLength(1)
  expect(f.notices()[0]).toContain("app:_trn_update_failed")
  expect(f.notices()[0]).toContain(
    "app:_trn_update_connection_failed_description"
  )
})
// The toast library closes a notice for a moment longer than it shows it, and
// takes with it whatever is shown in its place meanwhile.
it("a download that breaks at once after a check the person asked for is said, with Retry", async () => {
  const f = await fixture(brokenDownload)
  await f.askedCheck()
  expect(f.notices()).toHaveLength(1)
  expect(f.notices()[0]).toContain("app:_trn_update_failed")
  expect(f.notices()[0]).toContain("general:_trn_retry")
})
it("Retry pressed on a failure leaves the checking notice on screen", async () => {
  const f = await fixture(unreachable)
  await f.askedCheck()
  f.serve(slow)
  await f.press("general:_trn_retry")
  expect(f.notices()).toHaveLength(1)
  expect(f.notices()[0]).toContain("app:_trn_update_checking")
})
