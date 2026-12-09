import type { RestoreOutcome } from "../main/utils/databaseRestore"
/** A failed reset stays visible as text and can be retried. */
export function resetDatabaseClick(
  button: Pick<HTMLButtonElement, "disabled" | "textContent" | "style">,
  error: Pick<HTMLElement, "textContent">,
  invoke: () => Promise<RestoreOutcome>
) {
  return async () => {
    button.textContent = "Resetting..."
    button.disabled = true
    button.style.opacity = "0.6"
    error.textContent = ""
    try {
      const result = await invoke()
      if (result?.ok === true) return
      error.textContent =
        result?.ok === false
          ? result.message
          : "Reset did not complete. Please retry."
    } catch {
      error.textContent =
        "Reset did not complete. Current files and recovery copies must be preserved; check permissions and retry."
    }
    button.textContent = "Retry Reset"
    button.disabled = false
    button.style.opacity = "1"
  }
}

/**
 * How long the confirming button ignores clicks after it appears, so the
 * second click of a double click on the first button cannot land on it.
 */
export const RESET_CONFIRM_GUARD_MS = 600

/**
 * The reset of a screen whose first choice is something else: `open` shows
 * `panel`, which holds the warning, `confirm` and `cancel`, in place of the
 * `hide` elements, and takes the focus to `cancel`. Only `confirm` resets,
 * and it stays for a retry when the reset fails.
 */
export function revealedResetClick(io: {
  open: HTMLButtonElement
  panel: HTMLElement
  confirm: HTMLButtonElement
  cancel: HTMLButtonElement
  error: Pick<HTMLElement, "textContent">
  invoke: () => Promise<RestoreOutcome>
  hide: HTMLElement[]
  now?: () => number
}) {
  const now = io.now ?? (() => Date.now())
  const reset = resetDatabaseClick(io.confirm, io.error, io.invoke)
  let shownAt: number | undefined
  const displays = io.hide.map((element) => element.style.display)
  const show = (shown: boolean) => {
    shownAt = shown ? now() : undefined
    io.panel.style.display = shown ? "flex" : "none"
    io.hide.forEach((element, index) => {
      element.style.display = shown ? "none" : displays[index]
    })
  }

  io.panel.style.display = "none"
  // The focus follows the question, so a keyboard user lands on the safe
  // choice and comes back to where they were.
  io.open.addEventListener("click", () => {
    show(true)
    io.cancel.focus()
  })
  io.cancel.addEventListener("click", () => {
    show(false)
    io.open.focus()
  })
  io.confirm.addEventListener("click", async () => {
    if (shownAt === undefined || now() - shownAt < RESET_CONFIRM_GUARD_MS)
      return
    io.cancel.disabled = true
    io.cancel.style.opacity = "0.6"
    await reset()
    // A reset that worked leaves both busy until the restart.
    if (io.confirm.disabled) return
    io.cancel.disabled = false
    io.cancel.style.opacity = "1"
  })
}
