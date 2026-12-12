import { contextBridge, ipcRenderer } from "electron"
import { AD_VIEW } from "../main/adView/channels"

// The page can only provide labels and react to clicks. It has no way to show
// or hide the ad view.
function subscribe(channel: string, cb: () => void) {
  const listener = () => cb()
  ipcRenderer.on(channel, listener)
  return () => {
    ipcRenderer.removeListener(channel, listener)
  }
}

contextBridge.exposeInMainWorld("adView", {
  setLabels(whyAds: string) {
    ipcRenderer.send(AD_VIEW.setLabels, { whyAds })
  },
  setRemoveAds(label: string | null) {
    ipcRenderer.send(AD_VIEW.setRemoveAds, label)
  },
  onOpenWhyAds(cb: () => void) {
    return subscribe(AD_VIEW.hostOpenWhyAds, cb)
  },
  onOpenRemoveAds(cb: () => void) {
    return subscribe(AD_VIEW.hostOpenRemoveAds, cb)
  }
})
