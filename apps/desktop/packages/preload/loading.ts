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

/** Text only, for when the screen itself could not be drawn. */
function showPlainText(root: HTMLElement, log: Log[]) {
  const headline = document.createElement("h1")
  headline.textContent = "GDLauncher couldn't start"
  headline.style.margin = "24px"
  const pre = document.createElement("pre")
  pre.style.cssText =
    "margin: 0 24px 24px; overflow: auto; white-space: pre-wrap; user-select: text"
  pre.textContent = log.map((record) => record.message).join("\n")
  root.replaceChildren(headline, pre)
}

function useLoading() {
  // What the showing screen came from. After a window error the app keeps
  // running underneath, so the same error can arrive again and again; the
  // screen that shows stays. Only a core failure replaces a window error,
  // because it can name the database's problem and offer the backup.
  let showing: "window" | "core" | undefined
  const show = (
    from: "window" | "core",
    screen: Omit<Parameters<typeof showRecoveryScreen>[0], "root" | "ipc">
  ) => {
    if (showing === "core" || showing === from) return
    showing = from
    ipcRenderer.send(AD_VIEW.suppress, { reason: "fatal", on: true })
    oDiv.classList.add("appFatalCrash")
    try {
      showRecoveryScreen({ root: oDiv, ipc: ipcRenderer, ...screen })
    } catch (error) {
      console.error("The startup error screen could not be drawn:", error)
      showPlainText(oDiv, screen.log)
    }
  }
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
      show(moduleName === "CoreModule" ? "core" : "window", {
        cause: { screen: "fatal", moduleName, dbRecovery, backup: !!backup },
        testId: "recovery-fatal-screen",
        log: Array.isArray(error)
          ? error
          : [{ type: "error", message: String(error) }],
        version: __APP_VERSION__,
        moduleName,
        databasePath: databasePath(),
        backup
      })
    },

    backwardsMigrationError(logs?: Log[]) {
      show("core", {
        cause: { screen: "newer" },
        testId: "recovery-backwards-migration-screen",
        log: logs ?? [],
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
