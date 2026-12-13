import { render } from "solid-js/web"
import type { ParentProps } from "solid-js"
import { afterEach, expect, it, vi } from "vitest"
import Changelogs from "."
import changelogs from "./changelogs"

vi.mock("../../ModalLayout", () => ({
  default: (props: ParentProps) => <div>{props.children}</div>
}))
vi.mock("@gd/ui", () => ({
  Badge: (props: ParentProps) => <span>{props.children}</span>,
  Button: (props: ParentProps) => <button>{props.children}</button>
}))
vi.mock("@gd/i18n", () => ({
  Trans: (props: { key: string }) => <span>{props.key}</span>
}))
vi.mock("@/utils/rspcClient", () => ({
  rspc: { createMutation: () => ({ mutate: vi.fn() }) }
}))

afterEach(() => vi.unstubAllGlobals())

it("shows the full list by category and filters headings together with their entries", () => {
  vi.stubGlobal("__APP_VERSION__", "test")
  const root = document.createElement("div")
  document.body.append(root)
  const dispose = render(() => <Changelogs title="Changelog" />, root)
  try {
    const filters = Array.from(
      root.querySelectorAll<HTMLButtonElement>("button[aria-pressed]")
    )
    const types = ["new", "improved", "fixed"] as const
    const labels = ["New Features", "Improvements", "Bug Fixes"]
    const headings = () =>
      Array.from(root.querySelectorAll("section h2"), (el) => el.textContent)
    const titles = () =>
      Array.from(root.querySelectorAll("section h3"), (el) => el.textContent)
    const allTitles = types.flatMap((type) =>
      changelogs[type].map((entry) => entry.title)
    )
    expect(filters).toHaveLength(3)
    expect(root.querySelector("details")).toBeNull()
    expect(headings()).toEqual(labels)
    expect(titles()).toEqual(allTitles)
    for (const filter of filters) filter.click()
    expect(headings()).toEqual([])
    expect(titles()).toEqual([])
    expect(root.textContent).toContain("news:_trn_changelogs.no_changes")
    for (const [index, filter] of filters.entries()) {
      filter.click()
      const selected = changelogs[types[index]]
      expect(filter.getAttribute("aria-pressed")).toBe("true")
      expect(filter.textContent).toContain(String(selected.length))
      expect(headings()).toEqual([labels[index]])
      expect(titles()).toEqual(selected.map((entry) => entry.title))
      filter.click()
    }
    for (const filter of filters.reverse()) filter.click()
    expect(headings()).toEqual(labels)
    expect(titles()).toEqual(allTitles)
  } finally {
    dispose()
    root.remove()
  }
})
