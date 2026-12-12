import type { UpdateInfo } from "electron-updater"
export type UpdateState =
  | "idle"
  | "checking"
  | "downloading"
  | "downloaded"
  | "error"
  | "no-update"
  | "unsupported"
  | "manual-update"
/**
 * Shown translated by the renderer; `message` is English for logs and the
 * untranslated loading screen.
 */
export type UpdateErrorCode =
  | "prepare-failed"
  | "download-unavailable"
  | "update-changed"
  | "update-failed"
  | "check-failed"
  | "no-manual-download"
  | "manual-check-failed"
  | "install-folder-read-only"
export interface UpdateStateData {
  revision: number
  state: UpdateState
  updateInfo: (UpdateInfo & { downloadUrl: string | null }) | null
  progress: number
  error: { message: string; details: string; code?: UpdateErrorCode } | null
  /** The downloaded update, whatever the current check is doing. */
  readyUpdate?: {
    id: number
    version: string
    /** An older release the user agreed to go back to. */
    older?: true
  } | null
  /** An install stopped the core and failed: GDLauncher must restart. */
  restartRequired?: true
}
export interface CheckForUpdatesResult {
  status:
    | "checking"
    | "busy"
    | "snapshot-version"
    | "unsupported"
    | "manual-update"
    | "no-update"
    | "error"
  currentState: UpdateStateData
}
