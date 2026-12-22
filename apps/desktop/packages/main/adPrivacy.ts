import { app, BrowserWindow, type IpcMainInvokeEvent } from "electron"

// Regional consent requirements apply to the prompt, not the Manage button.
export function isAdPrivacySettingsAvailable(): boolean {
  return typeof app.overwolf?.openAdPrivacySettingsWindow === "function"
}

export async function shouldShowAdPrivacyNotice(): Promise<boolean> {
  if (!isAdPrivacySettingsAvailable()) return false
  // Keep the existing notice if an older runtime cannot determine the region.
  if (typeof app.overwolf.isCMPRequired !== "function") return true

  try {
    return await app.overwolf.isCMPRequired()
  } catch (error) {
    console.warn("Could not check Overwolf consent requirements", error)
    return true
  }
}

export async function openAdPrivacySettings(
  event: IpcMainInvokeEvent
): Promise<boolean> {
  if (!isAdPrivacySettingsAvailable()) return false

  const parent = BrowserWindow.fromWebContents(event.sender)
  if (!parent || parent.isDestroyed()) return false

  try {
    await app.overwolf.openAdPrivacySettingsWindow({ parent, modal: true })
    return true
  } catch (error) {
    console.warn("Could not open Overwolf ad privacy settings", error)
    return false
  }
}
