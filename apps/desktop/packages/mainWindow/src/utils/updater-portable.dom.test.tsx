import { afterEach, expect, it, vi } from "vitest"
import { render } from "solid-js/web"
import { toast, Toaster } from "somoto"
import { createUpdaterController } from "../../../main/utils/updaterController"
vi.mock("@gd/ui", async () => ({
  toast: (await import("somoto")).toast,
  Progress: () => <span />
}))
vi.mock("@gd/i18n", () => ({
  i18n: {
    language: "english",
    on: vi.fn(),
    t: (key: string, values?: { version?: string }) =>
      values?.version ? `${key} ${values.version}` : key
  }
}))
vi.mock("./rspcClient", () => ({
  rspc: {
    createQuery: () => {
      throw Error("No transport/query admitted")
    }
  }
}))
// A Windows copy unpacked from the ZIP. Nothing updates it, so GDLauncher
// says when a newer version is out, and neither downloads nor installs it.
let renderer: typeof import("./updater") | undefined,
  listener: ((_: unknown, state: any) => void) | undefined
const disposers: (() => void)[] = []
let offset = 0
const flush = async () => {
  for (let i = 0; i < 40; i++) await Promise.resolve()
}
afterEach(async () => {
  disposers.splice(0).forEach((d) => d())
  toast.dismiss()
  offset += 1000
  vi.useRealTimers()
  vi.unstubAllGlobals()
  document.body.textContent = ""
})
async function fixture(latest: string) {
  vi.useFakeTimers()
  vi.stubGlobal("__APP_VERSION__", "2.0.50")
  let checks = 0
  const published = { version: latest }
  const controller = createUpdaterController({
    version: "2.0.50",
    artifact: () => null,
    manual: async () =>
      published.version === "2.0.50"
        ? { noUpdate: true }
        : { version: published.version, files: [], downloadUrl: null },
    prepareShutdown: async () => {},
    isDownloaded: () => false,
    updatesItself: () => false,
    broadcast: (state: any) =>
      listener?.(null, { ...state, revision: state.revision + offset }),
    updater: {
      channel: null,
      allowPrerelease: false,
      allowDowngrade: false,
      on: () => {},
      checkForUpdates: async () => {
        checks++
        return {}
      },
      quitAndInstall: () => {}
    }
  } as any)
  Object.assign(window, {
    getCurrentOS: async () => ({ supportsAutoUpdate: false, portable: true }),
    getUpdateState: async () => ({
      ...controller.getState(),
      revision: controller.getState().revision + offset
    }),
    onUpdateStateChanged: (cb: any) => {
      listener = cb
    },
    checkForUpdates: async (channel: any) => {
      const result = await controller.check(channel)
      return {
        ...result,
        currentState: {
          ...result.currentState,
          revision: result.currentState.revision + offset
        }
      }
    }
  })
  renderer ??= await import("./updater")
  const container = document.createElement("div")
  document.body.append(container)
  disposers.push(render(() => <Toaster />, container))
  await flush()
  const settle = async (ms = 1000) => {
    await vi.advanceTimersByTimeAsync(ms)
    await flush()
  }
  return {
    published,
    libraryChecks: () => checks,
    notices: () =>
      [...container.querySelectorAll("[data-somoto-toast]")]
        .filter((node) => node.getAttribute("data-removed") !== "true")
        .map((node) => node.textContent ?? ""),
    buttons: () =>
      [...container.querySelectorAll("[data-somoto-toast] button")]
        .map((node) => node.textContent ?? "")
        .filter(Boolean),
    /** The check GDLauncher makes by itself, at launch and on its timer. */
    automaticCheck: async () => {
      await window.checkForUpdates("stable")
      await settle()
    },
    askedCheck: async () => {
      await renderer!.manualCheckForUpdates("stable")
      await settle()
    },
    /** Long enough for a notice to close by itself. */
    later: () => settle(20_000)
  }
}

it("the check at launch says a newer version is out, with nothing to install", async () => {
  const f = await fixture("2.0.51")
  await f.automaticCheck()
  expect(f.notices()).toHaveLength(1)
  expect(f.notices()[0]).toContain("app:_trn_update_version 2.0.51")
  expect(f.notices()[0]).toContain(
    "app:_trn_update_unavailable_no_download_description"
  )
  expect(f.buttons()).toEqual([])
  // The updater that would download the installer is never asked.
  expect(f.libraryChecks()).toBe(0)
})
it("the checks every 30 minutes do not say the same version again", async () => {
  const f = await fixture("2.0.51")
  await f.automaticCheck()
  await f.later()
  expect(f.notices()).toEqual([])
  await f.automaticCheck()
  expect(f.notices()).toEqual([])
})
it("a version released while GDLauncher runs is said once too", async () => {
  const f = await fixture("2.0.51")
  await f.automaticCheck()
  await f.later()
  f.published.version = "2.0.52"
  await f.automaticCheck()
  expect(f.notices()).toHaveLength(1)
  expect(f.notices()[0]).toContain("app:_trn_update_version 2.0.52")
})
it("a check the player asks for always answers", async () => {
  const f = await fixture("2.0.51")
  await f.automaticCheck()
  await f.later()
  await f.askedCheck()
  expect(f.notices()).toHaveLength(1)
  expect(f.notices()[0]).toContain("app:_trn_update_version 2.0.51")
})
it("a copy on the latest version is told nothing at launch", async () => {
  const f = await fixture("2.0.50")
  await f.automaticCheck()
  expect(f.notices()).toEqual([])
})
