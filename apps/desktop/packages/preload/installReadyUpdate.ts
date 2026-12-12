/** Reads the ready update's id before the IPC call, so a rejection for an
 * update that has since been replaced does not show over the newer one. */
export function installReadyUpdateAction(
  readyId: () => number | undefined,
  install: (id: number) => Promise<unknown>,
  failed: (message: string) => void
) {
  return async () => {
    const captured = readyId()
    if (captured === undefined) return
    try {
      await install(captured)
    } catch (error) {
      if (readyId() === captured)
        failed(
          error instanceof Error
            ? error.message
            : "Update installation failed. Check for updates and retry."
        )
    }
  }
}
