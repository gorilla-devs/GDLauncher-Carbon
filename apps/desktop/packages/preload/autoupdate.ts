import { FEReleaseChannel } from "@gd/core_module/bindings"
import { contextBridge, ipcRenderer, IpcRendererEvent } from "electron"

import type { UpdateStateData } from "../main/utils/updateState"

contextBridge.exposeInMainWorld(
  "checkForUpdates",
  async (releaseChannel: FEReleaseChannel, older?: boolean) =>
    ipcRenderer.invoke("checkForUpdates", releaseChannel, older === true)
)

contextBridge.exposeInMainWorld(
  "olderRelease",
  async (releaseChannel: FEReleaseChannel) =>
    ipcRenderer.invoke("olderRelease", releaseChannel)
)

contextBridge.exposeInMainWorld("installUpdate", async (expectedId?: number) =>
  ipcRenderer.invoke("installUpdate", expectedId)
)

contextBridge.exposeInMainWorld("getUpdateState", async () =>
  ipcRenderer.invoke("getUpdateState")
)

contextBridge.exposeInMainWorld(
  "onUpdateStateChanged",
  (cb: (_ev: IpcRendererEvent, _state: UpdateStateData) => void) =>
    ipcRenderer.on("gd-update-state-changed", cb)
)
