import type { MotionState } from "@/themes/motion"

/**
 * Opens fast and settles, closes evenly so the shrink shows. The top bar's
 * other buttons use the same timing.
 */
export const STRIP_OPEN_MS = 300
export const STRIP_CLOSE_MS = 260
export const STRIP_OPEN_EASE = "cubic-bezier(0.2, 0.8, 0.2, 1)"
export const STRIP_CLOSE_EASE = "cubic-bezier(0.4, 0, 0.2, 1)"

/**
 * While open: Esc closes it and refocuses the account button; focus leaving
 * or a press elsewhere closes it and leaves focus there. Returns the cleanup.
 */
export function watchOpenStrip(
  root: HTMLElement,
  close: (returnFocus: boolean) => void,
  doc: Document = document
): () => void {
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== "Escape") return
    const active = doc.activeElement
    if (active && active !== doc.body && !root.contains(active)) return
    e.preventDefault()
    e.stopPropagation()
    close(true)
  }
  const onPointerDown = (e: Event) => {
    if (!root.contains(e.target as Node)) close(false)
  }
  const onFocusOut = (e: FocusEvent) => {
    const next = e.relatedTarget as Node | null
    if (next && !root.contains(next)) close(false)
  }
  doc.addEventListener("keydown", onKeyDown, true)
  doc.addEventListener("pointerdown", onPointerDown, true)
  root.addEventListener("focusout", onFocusOut)
  return () => {
    doc.removeEventListener("keydown", onKeyDown, true)
    doc.removeEventListener("pointerdown", onPointerDown, true)
    root.removeEventListener("focusout", onFocusOut)
  }
}

/** Where "+" goes: the add-account flow, returning to this page. */
export function addAccountPath(location: {
  pathname: string
  search: string
}): string {
  const back = encodeURIComponent(`${location.pathname}${location.search}`)
  return `/?addMicrosoftAccount=true&returnTo=${back}`
}

/** Never with reduced motion (app or system setting) or a hidden window. */
export function animatesOpen(motion: MotionState): boolean {
  return motion === "run"
}
