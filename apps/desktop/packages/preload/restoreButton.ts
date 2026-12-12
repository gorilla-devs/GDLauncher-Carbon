import type {
  RestoreOutcome,
  RestoreRecoveryOutcome
} from "../main/utils/databaseRestore"
/**
 * The backup's day on the Restore button, in English as the label around it is,
 * whatever the system language ("25 Nov 2026"), in the viewer's time zone.
 */
export function backupDate(takenAt: number): string {
  return new Date(takenAt).toLocaleDateString("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric"
  })
}
/**
 * Recover database, on the startup screen of an interrupted restore. Success
 * stays busy through the restart; a failure shows its message as text and can
 * be retried.
 */
export function recoverRestoreClick(
  button: Pick<HTMLButtonElement, "disabled" | "textContent" | "style">,
  error: Pick<HTMLElement, "textContent">,
  invoke: () => Promise<RestoreRecoveryOutcome>
) {
  return async () => {
    button.textContent = "Recovering..."
    button.disabled = true
    button.style.opacity = "0.6"
    error.textContent = ""
    try {
      const result = await invoke()
      if (result?.ok === true) return
      error.textContent =
        result?.ok === false
          ? result.message
          : "Recovery did not complete. Please retry."
    } catch {
      error.textContent = "Recovery did not complete. Please retry."
    }
    button.textContent = "Retry Recover"
    button.disabled = false
    button.style.opacity = "1"
  }
}
/** Success stays busy through the restart; a failure shows as text and can be retried. */
export function restoreSnapshotClick(
  button: Pick<HTMLButtonElement, "disabled" | "textContent" | "style">,
  error: Pick<HTMLElement, "textContent">,
  invoke: () => Promise<RestoreOutcome>
) {
  return async () => {
    button.textContent = "Restoring..."
    button.disabled = true
    button.style.opacity = "0.6"
    error.textContent = ""
    try {
      const result = await invoke()
      if (result?.ok === true) return
      error.textContent =
        result?.ok === false
          ? result.message
          : "Restore did not complete. Please retry."
    } catch {
      error.textContent =
        "Restore did not complete. Check the backup and retry."
    }
    button.textContent = "Retry Restore"
    button.disabled = false
    button.style.opacity = "1"
  }
}
