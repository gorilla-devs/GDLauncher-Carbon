import { afterEach, expect, it, vi } from "vitest"
import { render } from "solid-js/web"
import { NoAddons } from "./NoAddons"

vi.mock("@gd/i18n", () => ({
  Trans: (p: any) => <span>{p.key}</span>
}))
vi.mock("@gd/ui", () => ({
  Button: (p: any) => <button onClick={p.onClick}>{p.children}</button>
}))
vi.mock("@/components/PlaceholderGorilla", () => ({
  PlaceholderGorilla: () => null
}))

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  document.body.textContent = ""
})
const mount = (props: Parameters<typeof NoAddons>[0]) => {
  const root = document.createElement("div")
  document.body.append(root)
  dispose = render(() => <NoAddons {...props} />, root)
  return root
}

it("says nothing is installed and offers to add some", () => {
  const add = vi.fn()
  const root = mount({ onAddAddons: add })
  expect(root.textContent).toContain("content:_trn_no_addons_text")
  root.querySelector("button")!.click()
  expect(add).toHaveBeenCalledOnce()
})

it("says nothing matches when add-ons are installed but hidden, with a way to clear the search", () => {
  const add = vi.fn()
  const clear = vi.fn()
  const root = mount({ onAddAddons: add, hidden: true, onClearSearch: clear })
  expect(root.textContent).toContain("content:_trn_no_addons_match")
  expect(root.textContent).not.toContain("content:_trn_no_addons_text")
  const buttons = [...root.querySelectorAll("button")]
  expect(buttons.map((b) => b.textContent)).toEqual([
    "content:_trn_clear_search"
  ])
  buttons[0].click()
  expect(clear).toHaveBeenCalledOnce()
  expect(add).not.toHaveBeenCalled()
})

it("offers no clear when only the type filters hide them", () => {
  const root = mount({ onAddAddons: vi.fn(), hidden: true })
  expect(root.textContent).toContain("content:_trn_no_addons_match")
  expect(root.querySelectorAll("button")).toHaveLength(0)
})
