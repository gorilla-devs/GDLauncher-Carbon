import { afterEach, expect, it, vi } from "vitest"
import type { IpcMainInvokeEvent } from "electron"
import {
  isAdPrivacySettingsAvailable,
  openAdPrivacySettings,
  shouldShowAdPrivacyNotice
} from "../adPrivacy"

const { app, open, fromWebContents } = vi.hoisted(() => ({
  app: {
    overwolf: undefined as
      | undefined
      | {
          openAdPrivacySettingsWindow: () => Promise<void>
          isCMPRequired?: () => Promise<boolean>
        }
  },
  open: vi.fn<() => Promise<void>>(),
  fromWebContents: vi.fn()
}))
vi.mock("electron", () => ({ app, BrowserWindow: { fromWebContents } }))

const event = { sender: {} } as IpcMainInvokeEvent

afterEach(() => {
  app.overwolf = undefined
  vi.restoreAllMocks()
  vi.resetAllMocks()
})

it("keeps Manage available without a regional consent check", async () => {
  app.overwolf = { openAdPrivacySettingsWindow: open }
  const parent = { isDestroyed: () => false }
  fromWebContents.mockReturnValue(parent)
  expect(isAdPrivacySettingsAvailable()).toBe(true)
  expect(await openAdPrivacySettings(event)).toBe(true)
  expect(fromWebContents).toHaveBeenCalledWith(event.sender)
  expect(open).toHaveBeenCalledWith({ parent, modal: true })
})

it("hides Manage when the runtime has no privacy API", async () => {
  expect(isAdPrivacySettingsAvailable()).toBe(false)
  expect(await openAdPrivacySettings(event)).toBe(false)
})

it.each([null, { isDestroyed: () => true }])(
  "skips a missing or closed parent",
  async (parent) => {
    app.overwolf = { openAdPrivacySettingsWindow: open }
    fromWebContents.mockReturnValue(parent)
    expect(await openAdPrivacySettings(event)).toBe(false)
    expect(open).not.toHaveBeenCalled()
  }
)

it("handles an Overwolf rejection", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
  app.overwolf = { openAdPrivacySettingsWindow: open }
  fromWebContents.mockReturnValue({ isDestroyed: () => false })
  open.mockRejectedValue(new Error("unavailable"))
  expect(await openAdPrivacySettings(event)).toBe(false)
  expect(warn).toHaveBeenCalledOnce()
})

it.each([true, false])(
  "shows the onboarding notice when CMP required is %s",
  async (required) => {
    app.overwolf = {
      openAdPrivacySettingsWindow: open,
      isCMPRequired: async () => required
    }
    expect(await shouldShowAdPrivacyNotice()).toBe(required)
    expect(isAdPrivacySettingsAvailable()).toBe(true)
  }
)

it("skips the notice without Overwolf", async () => {
  expect(await shouldShowAdPrivacyNotice()).toBe(false)
})

it("keeps the notice if the regional check is missing or fails", async () => {
  app.overwolf = { openAdPrivacySettingsWindow: open }
  expect(await shouldShowAdPrivacyNotice()).toBe(true)
  vi.spyOn(console, "warn").mockImplementation(() => {})
  app.overwolf.isCMPRequired = vi.fn().mockRejectedValue(new Error("offline"))
  expect(await shouldShowAdPrivacyNotice()).toBe(true)
})
