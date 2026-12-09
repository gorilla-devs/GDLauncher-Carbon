import { afterEach, expect, it, vi } from "vitest"
import { noticeAt } from "./updaterNotices.testing"
import { createRoot } from "solid-js"
import { toast, useSomoto } from "somoto"
import { gt } from "semver"
import { createUpdaterController } from "../../../main/utils/updaterController"
import {
  listenOlderReleaseQuestion,
  olderReleaseChoice,
  type OlderReleaseQuestion
} from "./olderReleaseQuestion"
vi.mock("@gd/ui", async () => ({
  toast: (await import("somoto")).toast,
  Progress: () => <span />
}))
vi.mock("@gd/i18n", () => ({
  i18n: {
    language: "english",
    on: vi.fn(),
    t: (key: string, options?: { version?: string }) =>
      options?.version ? `${key}:${options.version}` : key
  }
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
// A beta build whose Release Channel is set lower: the lower channel's latest
// release can be older than the build, and installing it is going back.
const BUILD = "2.1.0-beta.3"
const READY = "updater-downloading"
const CHECKING = "updater-checking"
let renderer: typeof import("./updater") | undefined,
  listener: ((_: unknown, state: any) => void) | undefined
const disposers: (() => void)[] = []
let offset = 0
const flush = async () => {
  for (let i = 0; i < 40; i++) await Promise.resolve()
}
afterEach(() => {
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
const titleOf = (shown: any) => {
  let title = shown?.title
  while (typeof title === "function") title = title()
  return String(title)
}
/** `stable` is what the Stable channel publishes; the beta channel has 2.1.1. */
async function fixture(stable: string | Error = "2.0.40") {
  vi.stubGlobal("__APP_VERSION__", BUILD)
  const events: Record<string, (...args: any[]) => void> = {}
  const checks: { channel: string | null; older: boolean }[] = []
  const order: string[] = []
  const updater = {
    channel: null as string | null,
    allowPrerelease: false,
    allowDowngrade: false,
    on: (event: string, callback: (...args: any[]) => void) => {
      events[event] = callback
    },
    // As electron-updater does: a newer release is downloaded, an older one
    // only when going back is allowed.
    checkForUpdates: async () => {
      order.push("check")
      checks.push({ channel: updater.channel, older: updater.allowDowngrade })
      const version =
        updater.channel === "latest" ? (stable as string) : "2.1.1"
      if (gt(version, BUILD) || updater.allowDowngrade) {
        events["update-available"]({ version, files: [] })
        events["update-downloaded"]()
      } else events["update-not-available"]()
      return {}
    },
    quitAndInstall: () => {}
  }
  const controller = createUpdaterController({
    version: BUILD,
    artifact: () => null,
    manual: async () => null,
    prepareShutdown: async () => {},
    isDownloaded: () => true,
    latestVersion: async () => {
      if (stable instanceof Error) throw stable
      return updater.channel === "latest" ? stable : "2.1.1"
    },
    broadcast: (state: any) =>
      listener?.(null, { ...state, revision: state.revision + offset }),
    updater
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
    checkForUpdates: (channel: any, older?: boolean) =>
      controller.check(channel, older),
    olderRelease: (channel: any) => controller.olderRelease(channel)
  })
  renderer ??= await import("./updater")
  let store!: ReturnType<typeof useSomoto>
  createRoot((d) => {
    disposers.push(d)
    store = useSomoto()
  })
  const questions: OlderReleaseQuestion[] = []
  disposers.push(
    listenOlderReleaseQuestion((question) => questions.push(question))
  )
  await flush()
  const save = vi.fn(() => {
    order.push("save")
  })
  return {
    checks,
    order,
    questions,
    save,
    choose: async (channel: "stable" | "beta" | "alpha") => {
      await renderer!.chooseReleaseChannel(channel, save)
      await flush()
    },
    manual: async (channel: "stable" | "beta" | "alpha") => {
      await renderer!.manualCheckForUpdates(channel)
      await flush()
    },
    find: (id: string) => store.toasts().find(noticeAt(id)) as any
  }
}

it("picking a lower channel with an older release asks, and saves and downloads nothing", async () => {
  const f = await fixture()
  await f.choose("stable")
  expect(f.questions).toHaveLength(1)
  expect(f.questions[0]).toMatchObject({ version: "2.0.40", channel: "stable" })
  expect(f.save).not.toHaveBeenCalled()
  expect(f.checks).toEqual([])
})
it("agreeing downloads the older release, then saves the channel", async () => {
  const f = await fixture()
  await f.choose("stable")
  f.questions[0].confirm()
  await flush()
  expect(f.checks).toEqual([{ channel: "latest", older: true }])
  // The saved setting starts a check of its own, which never goes back: it
  // must find the agreed one already under way.
  expect(f.order).toEqual(["check", "save"])
  expect(titleOf(f.find(READY))).toBe("app:_trn_update_older_ready:2.0.40")
})
it("a lower channel whose latest release is not older is saved without a question", async () => {
  const f = await fixture("2.1.0")
  await f.choose("stable")
  expect(f.questions).toEqual([])
  expect(f.save).toHaveBeenCalledTimes(1)
  expect(f.checks).toEqual([])
})
it("a channel that cannot be read is saved without a question", async () => {
  const f = await fixture(Error("synthetic metadata failure"))
  await f.choose("stable")
  expect(f.questions).toEqual([])
  expect(f.save).toHaveBeenCalledTimes(1)
})
it("a channel that does not answer is saved after five seconds", async () => {
  const f = await fixture()
  vi.useFakeTimers()
  Object.assign(window, { olderRelease: () => new Promise(() => {}) })
  const choosing = renderer!.chooseReleaseChannel("stable", f.save)
  await vi.advanceTimersByTimeAsync(4999)
  expect(f.save).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  await choosing
  expect(f.save).toHaveBeenCalledTimes(1)
  expect(f.questions).toEqual([])
})
it("a higher channel is saved at once", async () => {
  const f = await fixture()
  await f.choose("alpha")
  expect(f.questions).toEqual([])
  expect(f.save).toHaveBeenCalledTimes(1)
})
it("Check for updates on a lower channel asks, and checks nothing until agreed", async () => {
  const f = await fixture()
  await f.manual("stable")
  expect(f.questions).toHaveLength(1)
  expect(f.questions[0]).toMatchObject({ version: "2.0.40", channel: "stable" })
  expect(f.checks).toEqual([])
  expect(renderer!.isCheckingForUpdates()).toBe(false)
  expect(f.find(CHECKING)).toBeUndefined()
  f.questions[0].confirm()
  await flush()
  expect(f.checks).toEqual([{ channel: "latest", older: true }])
  expect(titleOf(f.find(READY))).toBe("app:_trn_update_older_ready:2.0.40")
})
it("Check for updates on a lower channel that is not older checks as usual", async () => {
  const f = await fixture("2.1.0")
  await f.manual("stable")
  expect(f.questions).toEqual([])
  expect(f.checks).toEqual([{ channel: "latest", older: false }])
  expect(titleOf(f.find(READY))).toBe("app:_trn_update_ready:2.1.0")
})
it("agreeing goes back even when a newer release was already downloaded", async () => {
  const f = await fixture()
  await f.manual("beta")
  expect(titleOf(f.find(READY))).toBe("app:_trn_update_ready:2.1.1")
  await f.choose("stable")
  f.questions[0].confirm()
  await flush()
  expect(f.checks.at(-1)).toEqual({ channel: "latest", older: true })
  expect(titleOf(f.find(READY))).toBe("app:_trn_update_older_ready:2.0.40")
})
it("the question names both versions and the channel", () => {
  const confirm = vi.fn()
  const texts: [string, unknown][] = []
  const choice = olderReleaseChoice(
    { version: "2.0.40", channel: "stable", confirm },
    (key, options) => {
      texts.push([key, options])
      return key
    },
    BUILD
  )
  expect(choice).toEqual({
    title: "app:_trn_update_older_title",
    message: "app:_trn_update_older_text",
    confirmLabel: "app:_trn_update_older_confirm",
    onConfirm: confirm
  })
  expect(texts).toEqual([
    ["app:_trn_update_older_title", { version: "2.0.40" }],
    ["settings:_trn_release_channel_stable", undefined],
    [
      "app:_trn_update_older_text",
      { channel: "settings:_trn_release_channel_stable", current: BUILD }
    ],
    ["app:_trn_update_older_confirm", { version: "2.0.40" }]
  ])
})
