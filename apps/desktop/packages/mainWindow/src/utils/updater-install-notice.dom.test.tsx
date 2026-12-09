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
vi.mock("./shutdownQuestion", () => ({
  confirmShutdownStops: async () => true
}))
// The notices as the window draws them, with their buttons pressed for real.
// The toast library closes a notice whose button was pressed a moment later,
// and takes with it whatever was shown in its place meanwhile.
let renderer: typeof import("./updater") | undefined,
  listener: ((_: unknown, state: any) => void) | undefined
const disposers: (() => void)[] = []
let offset = 0
const flush = async () => {
  for (let i = 0; i < 40; i++) await Promise.resolve()
}
// An install that is still under way when its test ends is failed here: the
// module keeps one install at a time between tests.
const underWay: ((error: Error) => void)[] = []
const neverStops = () =>
  new Promise<void>((_, reject) => {
    underWay.push(reject)
  })
afterEach(async () => {
  underWay.splice(0).forEach((fail) => fail(new Error("test over")))
  await flush()
  listener?.(null, {
    revision: offset + 999,
    state: "no-update",
    updateInfo: null,
    progress: 0,
    error: null
  })
  disposers.splice(0).forEach((d) => d())
  toast.dismiss()
  offset += 1000
  vi.useRealTimers()
  vi.unstubAllGlobals()
  document.body.textContent = ""
})
/** `shutdown` is the core being stopped for the install. */
async function fixture(shutdown: () => Promise<void>) {
  vi.useFakeTimers()
  const events: Record<string, (...args: any[]) => void> = {}
  const controller = createUpdaterController({
    version: "1.0.0",
    artifact: () => null,
    manual: async () => ({ noUpdate: true }),
    prepareShutdown: shutdown,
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
      checkForUpdates: async () => ({}),
      quitAndInstall: () => {}
    }
  } as any)
  Object.assign(window, {
    getCurrentOS: async () => ({ supportsAutoUpdate: true }),
    getUpdateState: async () => ({
      ...controller.getState(),
      revision: controller.getState().revision + offset
    }),
    onUpdateStateChanged: (cb: any) => {
      listener = cb
    },
    checkForUpdates: (channel: any) => controller.check(channel),
    installUpdate: (id?: number) => controller.install(id)
  })
  renderer ??= await import("./updater")
  const container = document.createElement("div")
  document.body.append(container)
  disposers.push(render(() => <Toaster />, container))
  await flush()
  events["update-available"]({
    version: "2.0.0",
    files: [{ url: "fixture.zip", sha512: "2.0.0" }],
    releaseDate: "2026-10-01"
  })
  events["update-downloaded"]()
  await flush()
  /** Long past the time a pressed notice takes to close. */
  const settle = async () => {
    await vi.advanceTimersByTimeAsync(1000)
    await flush()
  }
  return {
    /** The notices on screen, without one that is closing. */
    visible: () =>
      [...container.querySelectorAll("[data-somoto-toast]")]
        .filter((node) => node.getAttribute("data-removed") !== "true")
        .map((node) => node.textContent)
        .join("\n"),
    settle,
    press: async (label: string, wait = true) => {
      const button = [...container.querySelectorAll("button")].find(
        (node) => node.textContent === label
      )
      if (!button) throw new Error(`no button "${label}"`)
      button.click()
      if (wait) await settle()
    }
  }
}

it("Install Now pressed on the notice leaves the installing notice on screen", async () => {
  const f = await fixture(neverStops)
  expect(f.visible()).toContain("app:_trn_update_ready")
  await f.press("app:_trn_update_install_button")
  expect(f.visible()).toContain("app:_trn_update_installing")
})
it("an install that fails at once after Install Now still says so", async () => {
  const f = await fixture(async () => {
    throw new Error("synthetic shutdown failure")
  })
  await f.press("app:_trn_update_install_button")
  expect(f.visible()).toContain("app:_trn_update_failed")
})
it("Install Now pressed on the failure notice shows what happens next too", async () => {
  let stops = 0
  const f = await fixture(async () => {
    if (++stops === 1) throw new Error("synthetic shutdown failure")
    await neverStops()
  })
  await f.press("app:_trn_update_install_button")
  expect(f.visible()).toContain("app:_trn_update_failed")
  await f.press("app:_trn_update_install_button")
  expect(f.visible()).toContain("app:_trn_update_installing")
})
it("the ready notice asked for again right after Later stays on screen", async () => {
  const f = await fixture(neverStops)
  await f.press("app:_trn_update_later_button", false)
  await renderer!.manualCheckForUpdates("stable")
  await f.settle()
  expect(f.visible()).toContain("app:_trn_update_ready")
})
