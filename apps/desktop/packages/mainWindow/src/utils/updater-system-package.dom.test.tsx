import { afterEach, expect, it, vi } from "vitest"
import { noticeAt } from "./updaterNotices.testing"
import { createRoot } from "solid-js"
import { toast, useSomoto } from "somoto"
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
// A deb or rpm install updates through the system's package manager, which
// asks for an administrator password: at once after Install Now, or when
// GDLauncher is quit. The ready notice says so before either happens.
const READY = "updater-downloading"
let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  toast.dismiss()
  vi.unstubAllGlobals()
})
const textOf = (value: unknown) => {
  while (typeof value === "function") value = value()
  return String(value)
}
/** The ready notice of a deb or rpm install whose update was downloaded. */
async function readyNotice() {
  vi.stubGlobal("__APP_VERSION__", "2.0.50")
  let listener: ((_: unknown, state: any) => void) | undefined
  const events: Record<string, (...args: any[]) => void> = {}
  const controller = createUpdaterController({
    version: "2.0.50",
    artifact: () => null,
    manual: async () => null,
    prepareShutdown: async () => {},
    isDownloaded: () => true,
    broadcast: (state) => listener?.(null, state),
    updater: {
      channel: null,
      allowPrerelease: false,
      allowDowngrade: false,
      on: (event: string, callback: (...args: any[]) => void) => {
        events[event] = callback
      },
      checkForUpdates: async () => ({}),
      quitAndInstall: () => {}
    }
  })
  Object.assign(window, {
    getCurrentOS: async () => ({
      supportsAutoUpdate: true,
      updateAsksForPassword: true
    }),
    getUpdateState: async () => controller.getState(),
    onUpdateStateChanged: (callback: any) => {
      listener = callback
    }
  })
  await import("./updater")
  let store!: ReturnType<typeof useSomoto>
  createRoot((d) => {
    dispose = d
    store = useSomoto()
  })
  for (let i = 0; i < 40; i++) await Promise.resolve()
  events["update-available"]({ version: "2.0.51", files: [] })
  events["update-downloaded"]()
  for (let i = 0; i < 40; i++) await Promise.resolve()
  return store.toasts().find(noticeAt(READY)) as any
}

it("tells a deb or rpm install that its system will ask for a password", async () => {
  const notice = await readyNotice()
  expect(textOf(notice.title)).toBe("app:_trn_update_ready")
  expect(textOf(notice.description)).toBe(
    "app:_trn_update_ready_description_password"
  )
  expect(textOf(notice.action.label)).toBe("app:_trn_update_install_button")
})
