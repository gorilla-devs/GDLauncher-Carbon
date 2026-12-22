import type { BrowserWindow, Display, Rectangle } from "electron"
import { screen } from "electron"
import getAdSize from "./adSize"

function place(win: BrowserWindow, display: Display, bounds: Rectangle) {
  const { minWidth, minHeight } = getAdSize(display)
  const area = display.workArea
  if (area.width < minWidth || area.height < minHeight) return false
  const width = Math.min(area.width, Math.max(minWidth, bounds.width))
  const height = Math.min(area.height, Math.max(minHeight, bounds.height))
  // Lower the old display's minimum before moving to a smaller work area.
  win.setMinimumSize(minWidth, minHeight)
  win.setBounds({
    x: Math.max(area.x, Math.min(bounds.x, area.x + area.width - width)),
    y: Math.max(area.y, Math.min(bounds.y, area.y + area.height - height)),
    width,
    height
  })
  return true
}

export function moveToSecondMonitor(win: BrowserWindow) {
  if (
    win.isDestroyed() ||
    !win.isVisible() ||
    win.isMinimized() ||
    win.isFullScreen()
  )
    return
  const primary = screen.getPrimaryDisplay()
  if (screen.getDisplayMatching(win.getBounds()).id !== primary.id) return
  const target = screen.getAllDisplays().find((display) => {
    if (display.id === primary.id) return false
    const { minWidth, minHeight } = getAdSize(display)
    return (
      display.workArea.width >= minWidth && display.workArea.height >= minHeight
    )
  })
  if (!target) return

  const original = win.getNormalBounds()
  const maximized = win.isMaximized()
  const area = target.workArea
  if (maximized) win.unmaximize()
  place(win, target, {
    ...original,
    x: area.x + Math.round((area.width - original.width) / 2),
    y: area.y + Math.round((area.height - original.height) / 2)
  })
  const placed = win.getBounds()

  return () => {
    if (
      win.isDestroyed() ||
      !win.isVisible() ||
      win.isMinimized() ||
      win.isMaximized() ||
      win.isFullScreen()
    )
      return
    // A user move or resize takes precedence over automatic restoration.
    const current = win.getBounds()
    if (
      current.x !== placed.x ||
      current.y !== placed.y ||
      current.width !== placed.width ||
      current.height !== placed.height ||
      screen.getDisplayMatching(current).id !== target.id
    )
      return
    const source = screen.getAllDisplays().find((d) => d.id === primary.id)
    if (source && place(win, source, original) && maximized) win.maximize()
  }
}
