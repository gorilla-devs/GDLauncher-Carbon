import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { createDeleteGuard, DELETE_SETTLE_MS } from "./deleteGuard"

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve()
}

it("ignores a second press while the first delete runs", async () => {
  const guard = createDeleteGuard()
  let finish: () => void = () => {}
  const remove = vi.fn(
    (_name: string) => new Promise<void>((resolve) => (finish = resolve))
  )
  const press = guard.press(remove)

  press("World A")
  press("World B")
  expect(remove).toHaveBeenCalledExactlyOnceWith("World A")
  expect(guard.busy()).toBe(true)

  finish()
  await flush()
  press("World C")
  expect(remove).toHaveBeenCalledOnce()
})

it("takes presses again a second after the delete ended", async () => {
  const guard = createDeleteGuard()
  const remove = vi.fn(async (_name: string) => {})
  const press = guard.press(remove)

  press("World A")
  await flush()
  vi.advanceTimersByTime(DELETE_SETTLE_MS - 1)
  press("World B")
  expect(remove).toHaveBeenCalledOnce()
  expect(guard.busy()).toBe(true)

  vi.advanceTimersByTime(1)
  expect(guard.busy()).toBe(false)
  press("World B")
  expect(remove).toHaveBeenLastCalledWith("World B")
  expect(remove).toHaveBeenCalledTimes(2)
})

it("takes presses again after a delete that failed", async () => {
  const guard = createDeleteGuard()
  const remove = vi.fn((_name: string) => Promise.reject(new Error("refused")))
  const press = guard.press(remove)

  press("World A")
  await flush()
  vi.advanceTimersByTime(DELETE_SETTLE_MS)
  press("World A")
  expect(remove).toHaveBeenCalledTimes(2)
})

it("takes presses again after a press that only opened a question", () => {
  const guard = createDeleteGuard()
  const ask = vi.fn((_name: string) => {})
  const press = guard.press(ask)

  press("World A")
  vi.advanceTimersByTime(DELETE_SETTLE_MS)
  press("World A")
  expect(ask).toHaveBeenCalledTimes(2)
})

it("keeps lists apart", () => {
  const worlds = createDeleteGuard()
  const javas = createDeleteGuard()
  const removeWorld = vi.fn()
  const removeJava = vi.fn()

  worlds.press(removeWorld)()
  javas.press(removeJava)()
  expect(removeWorld).toHaveBeenCalledOnce()
  expect(removeJava).toHaveBeenCalledOnce()
  expect(worlds.busy()).toBe(true)
  expect(javas.busy()).toBe(true)
})
