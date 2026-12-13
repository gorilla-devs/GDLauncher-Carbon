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

it("filters each topic, keeps open topics open and restores all release notes", () => {
  vi.stubGlobal("__APP_VERSION__", "test")
  const root = document.createElement("div")
  document.body.append(root)
  const dispose = render(() => <Changelogs title="Changelog" />, root)
  try {
    const topics = Array.from(root.querySelectorAll("details"))
    const filters = Array.from(
      root.querySelectorAll<HTMLButtonElement>("button[aria-pressed]")
    )
    const changes = changelogs.sections.flatMap((section) => section.changes)
    expect(topics).toHaveLength(changelogs.sections.length)
    expect(filters).toHaveLength(3)
    expect(root.querySelectorAll("details h3")).toHaveLength(changes.length)
    topics[0].open = true
    for (const filter of filters) filter.click()
    expect(topics.every((topic) => topic.hidden)).toBe(true)
    expect(root.textContent).toContain("news:_trn_changelogs.no_changes")
    const types = ["new", "improved", "fixed"]
    for (const [index, filter] of filters.entries()) {
      filter.click()
      const selected = changes.filter((change) => change.type === types[index])
      expect(filter.getAttribute("aria-pressed")).toBe("true")
      expect(filter.textContent).toContain(String(selected.length))
      expect(
        Array.from(root.querySelectorAll("details h3"), (el) => el.textContent)
      ).toEqual(selected.map((change) => change.title))
      filter.click()
    }
    for (const filter of filters) filter.click()
    expect(topics[0].open).toBe(true)
    expect(topics.every((topic) => !topic.hidden)).toBe(true)
    expect(root.querySelectorAll("details h3")).toHaveLength(changes.length)
  } finally {
    dispose()
    root.remove()
  }
})
