import { Button } from "@gd/ui"
import {
  JSX,
  createEffect,
  createSignal,
  on,
  onCleanup,
  onMount
} from "solid-js"
import { useModalStackEntry } from "."
import { CancelLink, DialogFooter } from "./DialogFooter"
import { focusWasDropped } from "./dialogFocus"

export interface ConfirmCallbacks {
  /** The dialog stays open while it runs and after a failure (whose toast says why). */
  onConfirm: () => Promise<unknown>
  /** Runs once the dialog closed, so the opener can restore focus. */
  onClosed?: (confirmed: boolean) => void
}

/**
 * Busy while `onConfirm` runs, closed once it is done. Closes its own entry,
 * even if another dialog opened on top meanwhile.
 */
export function createConfirm(data: () => ConfirmCallbacks) {
  const stackEntry = useModalStackEntry()
  const [busy, setBusy] = createSignal(false)
  let confirmed = false

  onCleanup(() => data().onClosed?.(confirmed))

  const confirm = async () => {
    if (busy()) return
    setBusy(true)
    try {
      await data().onConfirm()
      confirmed = true
      stackEntry?.close()
    } catch (error) {
      // The mutation's toast tells the user; this keeps the detail.
      console.error("Confirm action failed:", error)
      setBusy(false)
    }
  }

  return { busy, confirm, cancel: () => stackEntry?.close() }
}

/**
 * Cancel as a quiet link, then the primary button. These dialogs delete
 * things, so Cancel takes focus and Enter or Esc change nothing.
 */
const ConfirmActions = (props: {
  busy: boolean
  /** Cannot confirm now; the dialog says why. */
  disabled?: boolean
  onConfirm: () => void
  onCancel: () => void
  confirmTestId?: string
  children: JSX.Element
}) => {
  let cancel: HTMLButtonElement | undefined
  let primary: HTMLButtonElement | undefined

  onMount(() => cancel?.focus({ preventScroll: true }))
  // Disabling the button while busy drops focus; a failure gives it back,
  // unless focus moved elsewhere on purpose (an error overlay's Dismiss).
  createEffect(
    on(
      () => props.busy,
      (busy, wasBusy) => {
        if (
          wasBusy &&
          !busy &&
          focusWasDropped(document.activeElement, document.body, [
            primary,
            cancel
          ])
        )
          primary?.focus()
      },
      { defer: true }
    )
  )

  return (
    <DialogFooter>
      <CancelLink
        ref={(el) => (cancel = el)}
        disabled={props.busy}
        onClick={props.onCancel}
      />
      <Button
        ref={primary}
        loading={props.busy}
        disabled={props.disabled}
        data-testid={props.confirmTestId}
        onClick={() => props.onConfirm()}
      >
        {props.children}
      </Button>
    </DialogFooter>
  )
}

export default ConfirmActions
