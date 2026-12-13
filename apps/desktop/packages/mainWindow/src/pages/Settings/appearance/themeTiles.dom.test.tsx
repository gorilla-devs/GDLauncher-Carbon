import { afterEach, expect, it, vi } from "vitest"
import { render } from "solid-js/web"
import BuiltinThemeTile from "./BuiltinThemeTile"
import InstalledThemeTile from "./InstalledThemeTile"

vi.mock("@gd/ui", async () => {
  const fixture = await import("@/test/uiFormsRealButton.fixture")
  return {
    ...fixture,
    Tooltip: fixture.Box,
    TooltipContent: () => null,
    TooltipTrigger: fixture.Box
  }
})
vi.mock("@gd/i18n", () => ({
  i18n: { language: "english", t: (k: string) => k },
  Trans: (p: any) => <span>{p.key}</span>,
  useTransContext: () => [(k: string) => k]
}))
vi.mock("@gd/i18n/helpers", () => ({ getThemeKey: (k: string) => k }))
vi.mock("@/utils/theme", () => ({
  applyThemeByName: vi.fn(),
  getThemeColor: () => "rgb(0, 0, 0)"
}))

let dispose: undefined | (() => void)
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.textContent = ""
})
function mount(component: () => any) {
  const root = document.createElement("div")
  document.body.append(root)
  dispose = render(component, root)
  return root
}
// The round badge with the tick on the selected tile.
function badge(root: HTMLElement) {
  return root.querySelector(".i-hugeicons\\:tick-02")!.parentElement!
}
// UnoCSS orders opacity-0 and opacity-100 by what else the app uses, so the
// shown state must not rely on one overriding the other.
function expectShown(el: Element) {
  expect(el.classList.contains("opacity-100")).toBe(true)
  expect(el.classList.contains("opacity-0")).toBe(false)
}

it("the saved built-in theme shows its tick", () => {
  const root = mount(() => (
    <BuiltinThemeTile
      theme="main"
      savedKey="main"
      season={undefined}
      onSelect={vi.fn()}
    />
  ))
  expectShown(badge(root))
})

it("the saved installed theme shows its tick", () => {
  const root = mount(() => (
    <InstalledThemeTile
      id="synthetic"
      model={{
        key: "user:synthetic",
        name: "Synthetic",
        author: null,
        previewUrl: null,
        shades: ["rgb(0, 0, 0)", "rgb(0, 0, 0)", "rgb(0, 0, 0)"],
        selectable: true,
        removable: true,
        active: true,
        warning: null
      }}
      savedKey="user:synthetic"
      onSelect={vi.fn()}
      onOpenFolder={vi.fn()}
      onRemove={vi.fn()}
    />
  ))
  expectShown(badge(root))
})
