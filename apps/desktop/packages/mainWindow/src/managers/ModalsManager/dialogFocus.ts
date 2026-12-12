// Keeps keyboard focus inside the open dialogs and restores it on close.
// Put `autofocus` on a control to start there (it gets focus once focusable);
// focusing in `onMount` loses to the focus scope of a menu that opened it.

/**
 * Marks content a dialog portals outside its element. Focus may go there and
 * Tab stays inside it, but the dialog must move focus there itself.
 */
export const DIALOG_PORTAL_ATTR = "data-dialog-portal"

/** Retries when something takes focus straight back out of a dialog. */
const MAX_RETRIES = 10
const RETRY_DELAY_MS = 20

const FOCUSABILITY_ATTRIBUTES = [
  "autofocus",
  "disabled",
  "hidden",
  "inert",
  "aria-hidden",
  "tabindex"
]

/** Kobalte's portalled popper content: listboxes, menus, popovers, tooltips. */
export const POPPER_SELECTOR = "[data-popper-positioner]"

/** Usable over an open dialog: toasts, Kobalte's top layer, dialog portals. */
const ALWAYS_REACHABLE_SELECTOR = `[data-somoto-toaster], [data-kb-top-layer], [${DIALOG_PORTAL_ATTR}]`

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button",
  "input:not([type='hidden'])",
  "select",
  "textarea",
  "iframe",
  "[contenteditable]:not([contenteditable='false'])",
  "[tabindex]"
].join(",")

/**
 * Checks selectors and attributes (jsdom has no layout). `aria-hidden` counts
 * only up to `boundary`, since a Kobalte modal popup aria-hides its dialog.
 */
export const isFocusable = (
  el: Element | null | undefined,
  boundary?: Element
): el is HTMLElement => {
  if (!(el instanceof HTMLElement) || !el.isConnected) return false
  if (!el.matches(FOCUSABLE_SELECTOR) || el.matches(":disabled")) return false
  let withinBoundary = true
  for (let node: Element | null = el; node; node = node.parentElement) {
    if (node.hasAttribute("hidden") || node.hasAttribute("inert")) return false
    if (withinBoundary && node.getAttribute("aria-hidden") === "true")
      return false
    if (node === boundary) withinBoundary = false
  }
  return (
    typeof el.checkVisibility !== "function" ||
    el.checkVisibility({ visibilityProperty: true })
  )
}

const inTabOrder = (el: HTMLElement) => {
  const tabindex = el.getAttribute("tabindex")
  return tabindex === null || Number.parseInt(tabindex, 10) >= 0
}

const isGroupedRadio = (el: Element): el is HTMLInputElement =>
  el instanceof HTMLInputElement && el.type === "radio" && el.name !== ""

/** Tab stops in DOM order. A radio group is one stop: its checked radio. */
export const getTabbables = (container: HTMLElement): HTMLElement[] => {
  const tabbables = Array.from(
    container.querySelectorAll(FOCUSABLE_SELECTOR)
  ).filter(
    (el): el is HTMLElement => isFocusable(el, container) && inTabOrder(el)
  )
  return tabbables.filter((el) => {
    if (!isGroupedRadio(el)) return true
    const group = tabbables.filter(
      (other): other is HTMLInputElement =>
        isGroupedRadio(other) &&
        other.name === el.name &&
        other.form === el.form
    )
    return el === (group.find((radio) => radio.checked) ?? group[0])
  })
}

/** An `autofocus` control that can take focus, else the dialog itself. */
export const initialFocusTarget = (dialog: HTMLElement): HTMLElement =>
  Array.from(dialog.querySelectorAll("[autofocus]")).find(
    (el): el is HTMLElement => isFocusable(el, dialog)
  ) ?? dialog

/** Where Tab must send focus to stay in `dialog`, or null if it already does. */
export const tabWrapTarget = (
  dialog: HTMLElement,
  active: Element | null,
  backwards: boolean
): HTMLElement | null => {
  const tabbables = getTabbables(dialog)
  if (tabbables.length === 0) return dialog
  const first = tabbables[0]
  const last = tabbables[tabbables.length - 1]
  if (!active || active === dialog || !dialog.contains(active))
    return backwards ? last : first

  const index = tabbables.indexOf(active as HTMLElement)
  if (index === -1) {
    // Focus is on something Tab skips (tabindex -1): go by DOM position.
    const follows = (el: Element) =>
      (active.compareDocumentPosition(el) &
        Node.DOCUMENT_POSITION_FOLLOWING) !==
      0
    return backwards
      ? (tabbables.findLast((el) => !follows(el)) ?? last)
      : (tabbables.find(follows) ?? first)
  }
  if (backwards) return index === 0 ? last : null
  return index === tabbables.length - 1 ? first : null
}

/**
 * Focus may sit outside the top dialog in open popper content (a closing
 * menu has `data-closed`), the toast region or the dialog's portals.
 */
export const isOutsideFocusAllowed = (target: Element): boolean => {
  const popper = target.closest(POPPER_SELECTOR)
  if (popper) return popper.querySelector(":scope > [data-closed]") === null
  return (
    target.closest(ALWAYS_REACHABLE_SELECTOR) !== null ||
    target.querySelector(":scope > [data-somoto-toaster]") !== null
  )
}

/**
 * Only when focus was left on body or in the closed dialog, the opener can
 * still take it, and it is not outside a dialog still on top.
 */
export const shouldRestoreFocus = ({
  opener,
  active,
  closed,
  top
}: {
  opener: HTMLElement | null
  active: Element | null
  closed: HTMLElement
  top: HTMLElement | null
}): boolean => {
  if (!isFocusable(opener)) return false
  if (top && !top.contains(opener)) return false
  return (
    !active || active === active.ownerDocument.body || closed.contains(active)
  )
}

interface Entry {
  dialog: HTMLElement
  opener: HTMLElement | null
  /** The opener was a popper item: the popper refocuses its trigger instead. */
  openerInPopper: boolean
  lastFocused: HTMLElement | null
  /** Focus has been on or inside the dialog. */
  placed: boolean
  retries: number
  /** A control inside has focus. */
  settled: boolean
  /** Watches for an `autofocus` control becoming ready, until settled. */
  observer: MutationObserver
}

export interface DialogFocusHandle {
  /** Call when the dialog closes, before or after its element goes. */
  close: () => void
}

export const createDialogFocus = (doc: Document) => {
  const stack: Entry[] = []
  const top = (): Entry | undefined => stack[stack.length - 1]
  const focus = (el: HTMLElement) => el.focus({ preventScroll: true })
  const isBody = (el: Element | null) => !el || el === doc.body

  /** Where focus last was inside, else the `autofocus` control, else the dialog. */
  const homeOf = (entry: Entry) =>
    entry.lastFocused &&
    entry.dialog.contains(entry.lastFocused) &&
    isFocusable(entry.lastFocused, entry.dialog)
      ? entry.lastFocused
      : initialFocusTarget(entry.dialog)

  const settle = (entry: Entry) => {
    entry.settled = true
    entry.observer.disconnect()
  }

  /**
   * Moves focus into `entry` if it is on top and nothing inside has it. Once
   * a move has landed it only moves focus that is still where the trap left
   * it. A move taken straight back (a closing menu) is retried.
   */
  const moveIn = (entry: Entry) => {
    if (entry.settled || entry !== top() || !entry.dialog.isConnected) return
    const active = doc.activeElement
    if (active !== entry.dialog && entry.dialog.contains(active)) {
      settle(entry)
      return
    }
    if (
      entry.placed &&
      !isBody(active) &&
      (active !== entry.dialog || entry.lastFocused)
    )
      return
    const target = homeOf(entry)
    if (target === active) {
      entry.placed = true
      return
    }
    focus(target)
    if (doc.activeElement !== target) {
      if (entry.retries < MAX_RETRIES) {
        entry.retries++
        setTimeout(() => moveIn(entry), RETRY_DELAY_MS)
      }
      return
    }
    entry.placed = true
    if (target !== entry.dialog) settle(entry)
  }

  /**
   * Focus in a toast or popper falls to body when that control goes: bring it
   * back. Removed elements may not fire focusout, so removals are watched too.
   */
  const pullBackFromBody = () => {
    const entry = top()
    if (!entry || !isBody(doc.activeElement)) return
    watchOutside(false)
    focus(homeOf(entry))
  }
  const outsideWatch = new MutationObserver(pullBackFromBody)
  let watchingOutside = false
  const watchOutside = (on: boolean) => {
    if (on === watchingOutside || !doc.body) return
    watchingOutside = on
    if (on) outsideWatch.observe(doc.body, { childList: true, subtree: true })
    else outsideWatch.disconnect()
  }

  const onFocusIn = (event: FocusEvent) => {
    const entry = top()
    const target = event.target
    if (!entry || !(target instanceof HTMLElement)) return
    if (entry.dialog.contains(target)) {
      watchOutside(false)
      if (target !== entry.dialog) entry.lastFocused = target
      return
    }
    if (isOutsideFocusAllowed(target)) {
      watchOutside(true)
      return
    }
    if (entry.openerInPopper && !entry.opener?.isConnected) {
      entry.opener = target
      entry.openerInPopper = false
    }
    focus(homeOf(entry))
  }

  /** Focus that only left the window stays put; body from inside is the dialog's business. */
  const onFocusOut = (event: FocusEvent) => {
    const entry = top()
    if (!entry || event.relatedTarget !== null) return
    if (event.target instanceof Node && entry.dialog.contains(event.target))
      return
    setTimeout(pullBackFromBody, 0)
  }

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== "Tab" || event.defaultPrevented) return
    if (event.altKey || event.ctrlKey || event.metaKey) return
    const entry = top()
    if (!entry) return
    const active = doc.activeElement
    // A dialog portal keeps Tab to itself while focus is in it.
    const portal = active?.closest(`[${DIALOG_PORTAL_ATTR}]`)
    const scope = portal instanceof HTMLElement ? portal : entry.dialog
    // A popper or the toasts handle Tab themselves.
    if (!isBody(active) && !scope.contains(active)) return
    const target = tabWrapTarget(scope, active, event.shiftKey)
    if (!target) return
    event.preventDefault()
    target.focus()
  }

  const close = (entry: Entry) => {
    const index = stack.indexOf(entry)
    if (index === -1) return
    stack.splice(index, 1)
    entry.observer.disconnect()
    if (stack.length === 0) watchOutside(false)
    for (const other of stack) {
      if (other.opener && entry.dialog.contains(other.opener)) {
        other.opener = entry.opener
        other.openerInPopper = entry.openerInPopper
      }
    }
    // After the modal's cleanup and a backdrop mousedown's focus change.
    setTimeout(() => {
      const newTop = top()
      if (
        shouldRestoreFocus({
          opener: entry.opener,
          active: doc.activeElement,
          closed: entry.dialog,
          top: newTop?.dialog ?? null
        })
      )
        focus(entry.opener!)
      if (!newTop) return
      const active = doc.activeElement
      if (active !== newTop.dialog && newTop.dialog.contains(active)) return
      if (active && !isBody(active) && isOutsideFocusAllowed(active)) return
      focus(homeOf(newTop))
    }, 0)
  }

  return {
    connect: () => {
      doc.addEventListener("focusin", onFocusIn)
      doc.addEventListener("focusout", onFocusOut)
      doc.addEventListener("keydown", onKeyDown)
    },
    disconnect: () => {
      doc.removeEventListener("focusin", onFocusIn)
      doc.removeEventListener("focusout", onFocusOut)
      doc.removeEventListener("keydown", onKeyDown)
      watchOutside(false)
      for (const entry of stack) entry.observer.disconnect()
      stack.length = 0
    },
    /** Call when a dialog opens. Its element may still be empty and detached. */
    open: (dialog: HTMLElement): DialogFocusHandle => {
      const active = doc.activeElement
      const opener =
        active instanceof HTMLElement && !isBody(active) ? active : null
      const entry: Entry = {
        dialog,
        opener,
        openerInPopper: opener?.closest(POPPER_SELECTOR) != null,
        lastFocused: null,
        placed: false,
        retries: 0,
        settled: false,
        observer: new MutationObserver(() => moveIn(entry))
      }
      entry.observer.observe(dialog, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: FOCUSABILITY_ATTRIBUTES
      })
      stack.push(entry)
      // After the modal's own onMount focus.
      setTimeout(() => moveIn(entry), 0)
      return { close: () => close(entry) }
    }
  }
}

/**
 * Focus was lost (nowhere, body, or a dialog button that just went disabled)
 * rather than moved on purpose, e.g. to an error overlay's Dismiss button.
 */
export const focusWasDropped = (
  active: Element | null,
  body: HTMLElement,
  own: (Element | undefined)[]
): boolean => !active || active === body || own.includes(active)
