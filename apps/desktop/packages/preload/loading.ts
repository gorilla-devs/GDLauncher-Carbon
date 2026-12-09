import { contextBridge, ipcRenderer } from "electron"
import type { DbRecoveryCategory } from "../main/utils/dbRecovery"
import { showRecoveryScreen } from "./recoveryScreen"
import { domReady } from "./utils"
import { AD_VIEW } from "../main/adView/channels"
import type { DatabaseBackup } from "../main/utils/coreOutput"
import { DATABASE } from "../main/utils/databaseFiles"

export interface Log {
  type: "info" | "error"
  message: string
}

function pathJoin(...paths: string[]) {
  let pathSep = "/"
  if (process.platform === "win32") {
    pathSep = "\\"
  }

  return paths.join(pathSep)
}

let oDiv: HTMLDivElement
function useLoading() {
  const show = (
    screen: Omit<Parameters<typeof showRecoveryScreen>[0], "root" | "ipc">
  ) => {
    oDiv.classList.add("appFatalCrash")
    showRecoveryScreen({ root: oDiv, ipc: ipcRenderer, ...screen })
  }
  const suppressAds = () =>
    ipcRenderer.send(AD_VIEW.suppress, { reason: "fatal", on: true })
  const databasePath = (): Promise<string> =>
    Promise.resolve(ipcRenderer.invoke("getRuntimePath")).then(
      (runtimePath: string) => pathJoin(runtimePath, DATABASE)
    )

  return {
    fatalError(
      error: string | Log[],
      moduleName: string,
      backup?: DatabaseBackup,
      dbRecovery?: DbRecoveryCategory
    ) {
      suppressAds()
      show({
        cause: { screen: "fatal", moduleName, dbRecovery, backup: !!backup },
        testId: "recovery-fatal-screen",
        log: Array.isArray(error)
          ? error.map((l) => l.message).join("\n\n")
          : String(error),
        version: __APP_VERSION__,
        moduleName,
        databasePath: databasePath(),
        backup
      })
    },

    backwardsMigrationError(logs?: Log[]) {
      suppressAds()
      show({
        cause: { screen: "newer" },
        testId: "recovery-backwards-migration-screen",
        log: (logs ?? []).map((l) => l.message).join("\n\n"),
        version: __APP_VERSION__,
        moduleName: "CoreModule",
        databasePath: databasePath()
      })
    }
  }
}

const { fatalError, backwardsMigrationError } = useLoading()

;(async () => {
  await domReady()
  oDiv = document.querySelector("#appFatalCrash")!
})()

contextBridge.exposeInMainWorld("fatalError", fatalError)
contextBridge.exposeInMainWorld(
  "backwardsMigrationError",
  backwardsMigrationError
)

contextBridge.exposeInMainWorld(
  "listenToCoreModuleProgress",
  (cb: (event: Electron.IpcRendererEvent, progress: number) => void) =>
    ipcRenderer.on("coreModuleProgress", cb)
)

contextBridge.exposeInMainWorld("getCurrentProgress", () =>
  ipcRenderer.invoke("getCurrentProgress")
)

contextBridge.exposeInMainWorld(
  "listenToCoreModuleStep",
  (
    cb: (
      event: Electron.IpcRendererEvent,
      step: { step: string; since: number }
    ) => void
  ) => ipcRenderer.on("coreModuleStep", cb)
)

contextBridge.exposeInMainWorld("getCoreModuleStep", () =>
  ipcRenderer.invoke("getCoreModuleStep")
)
