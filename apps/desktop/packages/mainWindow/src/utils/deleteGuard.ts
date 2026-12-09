import { type Accessor, createSignal, getOwner, onCleanup } from "solid-js"

/** How long a list ignores Delete after a delete has ended: long enough for
 *  the list to redraw and for the second click of a double click. */
export const DELETE_SETTLE_MS = 1000

/** One delete at a time in a list. After a press, every Delete of the list
 *  ignores presses until that delete has ended and `DELETE_SETTLE_MS` more
 *  have passed, so a second press cannot land on the row that moved under
 *  the pointer. `busy` is for drawing the Deletes dimmed meanwhile. */
export function createDeleteGuard(): {
  busy: Accessor<boolean>
  press: <A extends unknown[]>(
    _remove: (..._args: A) => unknown
  ) => (..._args: A) => void
} {
  const [busy, setBusy] = createSignal(false)
  let timer: ReturnType<typeof setTimeout> | undefined
  const settle = () => {
    clearTimeout(timer)
    timer = setTimeout(() => setBusy(false), DELETE_SETTLE_MS)
  }
  if (getOwner()) onCleanup(() => clearTimeout(timer))

  const press =
    <A extends unknown[]>(remove: (..._args: A) => unknown) =>
    (...args: A) => {
      if (busy()) return
      setBusy(true)
      let result: unknown
      try {
        result = remove(...args)
      } catch (error) {
        settle()
        throw error
      }
      // Its failure is told where it was before: only the waiting ends here.
      if (result instanceof Promise) result.then(settle, settle)
      else settle()
    }
  return { busy, press }
}
