import type { BrowserWindow } from "electron"

// Tells the page when its window is hidden, so theme motion can pause.
// `document.visibilityState` does not always change on minimise.
export function forwardWindowVisibility(
  win: Pick<BrowserWindow, "on" | "isVisible" | "isMinimized">,
  send: (visible: boolean) => void
): void {
  const hidden = () => send(false)
  const shown = () => send(win.isVisible() && !win.isMinimized())
  win.on("minimize", hidden)
  win.on("hide", hidden)
  win.on("restore", shown)
  win.on("show", shown)
}
