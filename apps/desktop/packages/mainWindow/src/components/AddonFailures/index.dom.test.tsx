import { afterEach, beforeAll, expect, it, vi } from "vitest"
import { render } from "solid-js/web"
import i18next, { type i18n as I18n } from "i18next"
import { createI18nOptions } from "../../../../../../../packages/i18n/index"
import content from "../../../../../../../packages/i18n/locale/english/content.json"
import notifications from "../../../../../../../packages/i18n/locale/english/notifications.json"
import tasks from "../../../../../../../packages/i18n/locale/english/tasks.json"
import ruContent from "../../../../../../../packages/i18n/locale/russian/content.json"
import ruNotifications from "../../../../../../../packages/i18n/locale/russian/notifications.json"
import ruTasks from "../../../../../../../packages/i18n/locale/russian/tasks.json"
import AddonFailures from "./index"
import { tellAddonFailure } from "./notice"

// Notices render through the shipped bundles, so a title that leaks English
// or HTML entities shows up here.
const c = vi.hoisted(() => ({
  i18n: undefined as unknown as I18n,
  tasks: [] as unknown[],
  options: undefined as Record<string, unknown> | undefined,
  query: vi.fn(),
  mutation: vi.fn(),
  openModal: vi.fn(),
  error: vi.fn(),
  dismiss: vi.fn()
}))
vi.mock("@gd/i18n", () => ({
  useTransContext: () => [
    (key: string, options?: Record<string, unknown>) => c.i18n.t(key, options)
  ],
  i18n: {
    t: (key: string, options?: Record<string, unknown>) =>
      c.i18n.t(key, options)
  }
}))
vi.mock("@gd/ui", () => ({ toast: { error: c.error, dismiss: c.dismiss } }))
vi.mock("@/managers/ModalsManager", () => ({
  useModal: () => ({ openModal: c.openModal })
}))
vi.mock("@/utils/rspcClient", () => ({
  rspc: {
    useContext: () => ({ client: { query: c.query, mutation: c.mutation } }),
    createQuery: (options: () => Record<string, unknown>) => {
      c.options = options()
      return {
        get data() {
          return c.tasks
        }
      }
    }
  }
}))

let nextId = 100
const failed = (translation: string, args: object) => ({
  id: nextId++,
  name: { translation, args },
  progress: {
    type: "Failed",
    value: {
      cause: [{ display: "Checksum mismatch", debug: "debug" }],
      backtrace: ""
    }
  }
})

let dispose: (() => void) | undefined
beforeAll(async () => {
  c.i18n = i18next.createInstance()
  await c.i18n.init(
    createI18nOptions(
      "russian",
      { content, notifications, tasks },
      { content: ruContent, notifications: ruNotifications, tasks: ruTasks }
    )
  )
})
afterEach(() => {
  dispose?.()
  document.body.textContent = ""
  c.query.mockReset()
  c.mutation.mockReset()
  c.openModal.mockReset()
  c.error.mockReset()
  c.dismiss.mockReset()
})

const mount = (list: unknown[]) => {
  c.tasks = list
  const root = document.createElement("div")
  document.body.append(root)
  dispose = render(() => <AddonFailures />, root)
  return root
}
const titles = () => c.error.mock.calls.map((call) => call[0])

it("puts nothing in the top bar", () => {
  const root = mount([failed("InstanceTaskInstallMod", { mod_name: "A" })])
  expect(root.childElementCount).toBe(0)
})

it("tells each failure no page told, in the player's words", () => {
  mount([
    failed("ServerTaskInstallMod", {
      // The backend's fixed English label, never shown to the player.
      mod_name: "Server addon and required dependencies",
      server_name: "Tom & Jerry"
    }),
    failed("InstanceTaskStageDatapack", {
      mod_name: "Dungeons & Taverns",
      instance_name: "Bob's World"
    })
  ])
  expect(titles()).toEqual([
    "Установка дополнений на Tom & Jerry",
    c.i18n.t("notifications:_trn_addon_install_failed", {
      title: "Dungeons & Taverns",
      interpolation: { escapeValue: false }
    })
  ])
  expect(titles().join()).not.toContain("Server addon")
  expect(titles().join()).not.toMatch(/&(amp|#39|quot|lt|gt);/)
})

it("a failure its page already told gets no second notice", () => {
  const task = failed("InstanceTaskInstallMod", { mod_name: "A" })
  tellAddonFailure(task as any, "A installation failed")
  c.error.mockReset()
  mount([task])
  expect(c.error).not.toHaveBeenCalled()
})

it("reads the task list when the core says it changed, not every second", () => {
  mount([])
  expect(c.options?.queryKey).toEqual(["vtask.getTasks"])
  expect(c.options?.refetchInterval).toBeUndefined()
})

it("Error details opens the dialog, and closing the notice forgets the failure", async () => {
  const task = failed("InstanceTaskInstallMod", { mod_name: "A" })
  c.query.mockResolvedValue({ type: "Failed", value: task })
  c.mutation.mockResolvedValue(null)
  mount([task])
  const options = c.error.mock.lastCall![1]
  options.action.onClick()
  expect(c.openModal).toHaveBeenCalledWith(
    { name: "addonFailureDetails" },
    { task, title: c.error.mock.lastCall![0] }
  )
  options.onDismiss()
  await vi.waitFor(() =>
    expect(c.mutation).toHaveBeenCalledWith(["vtask.dismissTask", task.id])
  )
})

it("words a failure from the code of its refusal, with the file name as typed", () => {
  const coded = failed("InstanceTaskStageDatapack", {
    mod_name: "Pack",
    instance_name: "Home"
  })
  coded.progress.value.cause = [
    {
      display: "Failed to download data pack pack.zip: timed out",
      debug: "debug",
      code: "DATAPACK_DOWNLOAD_FAILED",
      data: { filename: "Tom & Jerry's <pack>.zip", cause: "timed out" }
    } as any
  ]
  mount([coded])
  expect(c.error.mock.lastCall![1].description).toBe(
    "Не удалось скачать «Tom & Jerry's <pack>.zip»."
  )
})
