import { app } from "electron"

export const devToolsEnabled = import.meta.env.DEV && !app.isPackaged
