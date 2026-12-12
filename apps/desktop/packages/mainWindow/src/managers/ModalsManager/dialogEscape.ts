// Whether Escape closes the top modal. Free of solid-js so jsdom tests can
// drive it; used by the ModalsManager's keydown listener.

import { POPPER_SELECTOR } from "./dialogFocus"

/** Popups that handle Escape themselves: listboxes, menus and open poppers except tooltips. */
const OPEN_POPUP_SELECTOR = `[role="listbox"], [role="menu"], ${POPPER_SELECTOR} > :not([data-closed]):not([role="tooltip"])`

/**
 * Read on the document after the focused control's handlers. Not while an
 * IME is composing, a popup is open, or a control cancelled the Escape.
 * Kobalte's Tabs cancel every Escape, so on a tab that cancel is ignored.
 */
export const escapeClosesModal = (
  event: KeyboardEvent,
  doc: Document
): boolean => {
  if (event.key !== "Escape" || event.isComposing) return false
  if (doc.querySelector(OPEN_POPUP_SELECTOR)) return false
  if (!event.defaultPrevented) return true
  return (
    event.target instanceof Element &&
    event.target.closest('[role="tablist"]') !== null
  )
}
