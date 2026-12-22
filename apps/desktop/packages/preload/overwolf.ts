import { contextBridge, ipcRenderer } from "electron"

contextBridge.exposeInMainWorld("openAdPrivacySettings", () => {
  return ipcRenderer.invoke("openAdPrivacySettings")
})

contextBridge.exposeInMainWorld("isAdPrivacySettingsAvailable", () => {
  return ipcRenderer.invoke("isAdPrivacySettingsAvailable")
})

contextBridge.exposeInMainWorld("shouldShowAdPrivacyNotice", () => {
  return ipcRenderer.invoke("shouldShowAdPrivacyNotice")
})
