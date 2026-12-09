import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { createSignal, For } from "solid-js"
import { render } from "solid-js/web"

vi.mock("@gd/ui", () => import("@/test/uiBasic.fixture"))
vi.mock("@gd/i18n", () => ({
  Trans: (props: any) => <span>{props.key}</span>
}))
import { createDeleteColumn } from "./deleteColumn"

let dispose: (() => void) | undefined
beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }))
afterEach(() => {
  dispose?.()
  document.body.textContent = ""
  vi.useRealTimers()
})
const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve()
}

it("a second press on a row's Delete just after a row went does not delete the row that moved up", async () => {
  const [rows, setRows] = createSignal(["sodium.jar", "lithium.jar"])
  const onDelete = vi.fn(async (row: string) => {
    setRows((all) => all.filter((name) => name !== row))
  })
  const column = createDeleteColumn({ onDelete }) as any
  const root = document.createElement("div")
  document.body.append(root)
  dispose = render(
    () => (
      <For each={rows()}>
        {(row) => column.cell({ row: { original: row } })}
      </For>
    ),
    root
  )
  const button = () =>
    root.querySelector<HTMLElement>('[data-testid="mod-row-delete"]')!

  button().click()
  await flush()
  expect(rows()).toEqual(["lithium.jar"])
  expect(button().dataset.disabled).toBe("true")
  button().click()
  expect(onDelete).toHaveBeenCalledExactlyOnceWith("sodium.jar")

  vi.advanceTimersByTime(1000)
  await flush()
  expect(button().dataset.disabled).toBe("false")
  button().click()
  expect(onDelete).toHaveBeenLastCalledWith("lithium.jar")
})
