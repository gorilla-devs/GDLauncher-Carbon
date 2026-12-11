import { afterEach, expect, it, vi } from "vitest"

const c = vi.hoisted(() => ({
  error: vi.fn(),
  dismiss: vi.fn()
}))
vi.mock("@gd/ui", () => ({ toast: { error: c.error, dismiss: c.dismiss } }))
vi.mock("@gd/i18n", () => ({
  i18n: { t: (key: string) => key }
}))

import {
  forgetAddonFailure,
  quietAddonFailure,
  serveAddonFailures,
  tellAddonFailure,
  tellAttemptFailure,
  wasTold
} from "./notice"

let nextId = 1
const failed = (display = "Checksum mismatch") =>
  ({
    id: nextId++,
    name: { translation: "InstanceTaskInstallMod", args: {} },
    progress: {
      type: "Failed",
      value: { cause: [{ display, debug: "debug" }], backtrace: "" }
    }
  }) as any

const shell = { openDetails: vi.fn(), forget: vi.fn() }
const stop = serveAddonFailures(shell)
afterEach(() => {
  c.error.mockReset()
  c.dismiss.mockReset()
  shell.openDetails.mockReset()
  shell.forget.mockReset()
})

const lastOptions = () => c.error.mock.lastCall![1]

it("shows a failure with its reason until the player closes it", () => {
  const task = failed()
  tellAddonFailure(task, "Fabric API installation failed")
  expect(c.error).toHaveBeenCalledWith(
    "Fabric API installation failed",
    expect.objectContaining({
      id: `addon-failure-${task.id}`,
      duration: Infinity,
      description: "Checksum mismatch"
    })
  )
})

it("closing the notice forgets the failure", () => {
  const task = failed()
  tellAddonFailure(task, "A installation failed")
  lastOptions().onDismiss()
  expect(shell.forget).toHaveBeenCalledWith(task.id)
})

it("Error details opens that failure's details", () => {
  const task = failed()
  tellAddonFailure(task, "A installation failed")
  expect(lastOptions().action.label).toBe("content:_trn_addon_failures.details")
  lastOptions().action.onClick()
  expect(shell.openDetails).toHaveBeenCalledWith(task, "A installation failed")
  expect(shell.forget).not.toHaveBeenCalled()
})

it("the page's words replace the shell's on the same notice", () => {
  const task = failed()
  tellAddonFailure(task, "[1.20.1] A 1.0 installation failed")
  tellAddonFailure(task, "A installation failed")
  expect(c.error).toHaveBeenCalledTimes(2)
  expect(c.error.mock.calls.map((call) => call[1].id)).toEqual([
    `addon-failure-${task.id}`,
    `addon-failure-${task.id}`
  ])
  expect(wasTold(task.id)).toBe(true)
})

it("a failure the player closed does not come back", () => {
  const task = failed()
  tellAddonFailure(task, "A installation failed")
  lastOptions().onDismiss()
  tellAddonFailure(task, "A installation failed")
  expect(c.error).toHaveBeenCalledTimes(1)
})

it("closing its details forgets the failure once", () => {
  const task = failed()
  tellAddonFailure(task, "A installation failed")
  forgetAddonFailure(task.id)
  forgetAddonFailure(task.id)
  tellAddonFailure(task, "A installation failed")
  expect(shell.forget).toHaveBeenCalledTimes(1)
  expect(c.error).toHaveBeenCalledTimes(1)
})

it("a failure shown in its own dialog gets no notice", () => {
  const task = failed()
  tellAddonFailure(task, "A installation failed")
  quietAddonFailure(task.id)
  expect(c.dismiss).toHaveBeenCalledWith(`addon-failure-${task.id}`)
  expect(wasTold(task.id)).toBe(true)
})

it("a page tells a failed task as its notice, and an unreadable end as a plain toast", () => {
  const task = failed()
  tellAttemptFailure(
    { type: "Failed", value: task },
    "A installation failed",
    "Checksum mismatch"
  )
  expect(lastOptions()).toMatchObject({
    id: `addon-failure-${task.id}`,
    duration: Infinity
  })
  tellAttemptFailure(
    { type: "Unavailable" },
    "B installation failed",
    "The launcher lost track of it"
  )
  expect(c.error).toHaveBeenLastCalledWith("B installation failed", {
    description: "The launcher lost track of it"
  })
})

it("a notice raised while no shell serves it still shows", () => {
  stop()
  const task = failed()
  tellAddonFailure(task, "A installation failed")
  expect(() => lastOptions().onDismiss()).not.toThrow()
  expect(c.error).toHaveBeenCalledTimes(1)
})
