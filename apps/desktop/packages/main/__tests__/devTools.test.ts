import { afterEach, expect, it, vi } from "vitest"

const app = vi.hoisted(() => ({ isPackaged: false }))
vi.mock("electron", () => ({ app }))

afterEach(() => {
  vi.unstubAllEnvs()
  vi.resetModules()
})

it.each([
  { dev: true, packaged: false, enabled: true },
  { dev: true, packaged: true, enabled: false },
  { dev: false, packaged: false, enabled: false },
  { dev: false, packaged: true, enabled: false }
])(
  "sets DevTools to $enabled for dev=$dev and packaged=$packaged",
  async ({ dev, packaged, enabled }) => {
    vi.stubEnv("DEV", dev)
    app.isPackaged = packaged
    const { devToolsEnabled } = await import("../devTools")
    expect(devToolsEnabled).toBe(enabled)
  }
)
