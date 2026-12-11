import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { render } from "solid-js/web"
import Notifications from "./index"

const GB = 1024 * 1024 * 1024
const c = vi.hoisted(() => ({
  sizes: undefined as { gdlauncher: number; minecraft: number } | undefined,
  options: undefined as Record<string, unknown> | undefined,
  openModal: vi.fn(),
  ad: { width: 440, height: 900, shouldShow: true, besideNavbar: false }
}))
vi.mock("@/utils/adhelper", () => ({ default: c.ad }))
vi.mock("@gd/i18n", () => ({
  useTransContext: () => [
    (key: string, options?: { size?: string }) =>
      options?.size ? `${key}(${options.size})` : key
  ]
}))
vi.mock("@/managers/ModalsManager", () => ({
  useModal: () => ({ openModal: c.openModal })
}))
vi.mock("@/utils/rspcClient", () => ({
  rspc: {
    createQuery: (options: () => Record<string, unknown>) => {
      c.options = options()
      return {
        get data() {
          return c.sizes
        }
      }
    }
  }
}))

let dispose: (() => void) | undefined
let root: HTMLElement
beforeEach(() => {
  root = document.createElement("div")
  document.body.append(root)
})
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.textContent = ""
  c.openModal.mockReset()
})

const mount = async (props: { rail?: boolean } = {}) => {
  dispose = render(() => <Notifications {...props} />, root)
}
const icon = () =>
  root.querySelector<HTMLButtonElement>('[data-gdl~="nav.notifications"]')
const list = () => document.querySelector<HTMLElement>('[role="dialog"]')

it("shows nothing while there is nothing to tell", async () => {
  c.sizes = { gdlauncher: 0.5 * GB, minecraft: 9 * GB }
  await mount()
  expect(c.options?.queryKey).toEqual(["settings.getCacheSizes"])
  expect(icon()).toBeNull()
})

it("a launcher database over 2 GB shows the icon; its list names the size and cleans up", async () => {
  c.sizes = { gdlauncher: 2.5 * GB, minecraft: 1 * GB }
  await mount()
  expect(icon()).not.toBeNull()
  expect(list()).toBeNull()
  icon()!.click()
  expect(list()!.textContent).toContain(
    "settings:_trn_cache_storage_bloat_banner_title(3.50 GB)"
  )
  ;[...list()!.querySelectorAll("button")]
    .find((b) => b.textContent?.includes("_trn_cache_storage_clean_up"))!
    .click()
  expect(c.openModal).toHaveBeenCalledWith({ name: "cacheCleanup" })
  expect(list()).toBeNull()
})

it("the list opens left of the icon, level with its top", async () => {
  c.sizes = { gdlauncher: 2.5 * GB, minecraft: 0 }
  c.ad.shouldShow = false
  await mount()
  vi.spyOn(window, "innerWidth", "get").mockReturnValue(1600)
  vi.spyOn(icon()!, "getBoundingClientRect").mockReturnValue({
    left: 1171,
    right: 1201,
    top: 15,
    bottom: 45
  } as DOMRect)
  icon()!.click()
  expect(list()!.style.right).toBe("437px")
  expect(list()!.style.top).toBe("15px")
  c.ad.shouldShow = true
})

it("beside the icon, the list still ends left of the ad column", async () => {
  c.sizes = { gdlauncher: 2.5 * GB, minecraft: 0 }
  await mount()
  vi.spyOn(window, "innerWidth", "get").mockReturnValue(1600)
  vi.spyOn(icon()!, "getBoundingClientRect").mockReturnValue({
    left: 1171,
    right: 1201,
    top: 15,
    bottom: 45
  } as DOMRect)
  icon()!.click()
  // The ad column starts at 1600 - 440 = 1160; the list keeps 8 px from it.
  expect(list()!.style.right).toBe("448px")
  expect(list()!.style.top).toBe("15px")
})

it("in the rail, the list opens beside the icon", async () => {
  c.sizes = { gdlauncher: 2.5 * GB, minecraft: 0 }
  await mount({ rail: true })
  vi.spyOn(icon()!, "getBoundingClientRect").mockReturnValue({
    left: 12,
    right: 52,
    top: 300,
    bottom: 340
  } as DOMRect)
  icon()!.click()
  expect(list()!.style.left).toBe("60px")
  expect(list()!.style.top).toBe("300px")
})

it("Escape and a click elsewhere close the list", async () => {
  c.sizes = { gdlauncher: 2.5 * GB, minecraft: 0 }
  await mount()
  icon()!.click()
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))
  expect(list()).toBeNull()
  icon()!.click()
  document.body.dispatchEvent(
    new PointerEvent("pointerdown", { bubbles: true })
  )
  expect(list()).toBeNull()
})

// Last: a dismissal lasts for the rest of the session.
it("Dismiss hides it until the next launch, and the icon goes with it", async () => {
  c.sizes = { gdlauncher: 2.5 * GB, minecraft: 0 }
  await mount()
  icon()!.click()
  list()!
    .querySelector<HTMLButtonElement>('[aria-label="general:_trn_dismiss"]')!
    .click()
  expect(list()).toBeNull()
  expect(icon()).toBeNull()
})
