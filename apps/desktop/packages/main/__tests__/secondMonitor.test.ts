import { beforeEach, expect, it, vi } from "vitest"
import type { BrowserWindow, Rectangle } from "electron"
import { moveToSecondMonitor } from "../secondMonitor"

const primary = { id: 1, workArea: { x: 0, y: 0, width: 1920, height: 1040 } }
const left = { id: 2, workArea: { x: -1280, y: -80, width: 1280, height: 800 } }
let displays = [primary, left]
vi.mock("electron", () => ({
  screen: {
    getPrimaryDisplay: () => primary,
    getAllDisplays: () => displays,
    getDisplayMatching: (r: Rectangle) => (r.x < 0 ? left : primary)
  }
}))
vi.stubGlobal("__SHOWCASE_MODE__", false)

const original = { x: 120, y: 44, width: 1500, height: 960 }
function fakeWindow() {
  let bounds = { ...original }
  return {
    getBounds: () => bounds,
    getNormalBounds: () => bounds,
    setMinimumSize: vi.fn(),
    setBounds: vi.fn((next: Rectangle) => {
      bounds = next
    }),
    isVisible: () => true,
    isDestroyed: () => false,
    isMaximized: () => false,
    isMinimized: () => false,
    isFullScreen: () => false,
    maximize: vi.fn(),
    unmaximize: vi.fn()
  } as unknown as BrowserWindow
}
beforeEach(() => {
  displays = [primary, left]
})
it("fits a smaller monitor with negative coordinates then restores the original window", () => {
  const win = fakeWindow()
  const restore = moveToSecondMonitor(win)
  expect(win.getBounds()).toEqual(left.workArea)
  restore!()
  expect(win.getBounds()).toEqual(original)
})
it("leaves a launcher already on a secondary display alone", () => {
  const win = fakeWindow()
  win.setBounds(left.workArea)
  expect(moveToSecondMonitor(win)).toBeUndefined()
  expect(win.setBounds).toHaveBeenCalledTimes(1)
})
it("ignores single and undersized displays", () => {
  const win = fakeWindow()
  displays = [primary]
  expect(moveToSecondMonitor(win)).toBeUndefined()
  displays.push({ ...left, workArea: { ...left.workArea, width: 700 } })
  expect(moveToSecondMonitor(win)).toBeUndefined()
  expect(win.setBounds).not.toHaveBeenCalled()
})
it("restores the maximized state", () => {
  const win = fakeWindow()
  win.isMaximized = vi.fn().mockReturnValueOnce(true).mockReturnValue(false)
  const restore = moveToSecondMonitor(win)
  expect(win.unmaximize).toHaveBeenCalledOnce()
  restore!()
  expect(win.maximize).toHaveBeenCalledOnce()
})
it.each(["manual", "unplug", "closed", "minimized", "hidden"])(
  "does not restore after %s",
  (reason) => {
    const win = fakeWindow()
    const restore = moveToSecondMonitor(win)
    if (reason === "manual") win.setBounds({ ...left.workArea, width: 1000 })
    if (reason === "unplug") displays = [left]
    if (reason === "closed") win.isDestroyed = () => true
    if (reason === "minimized") win.isMinimized = () => true
    if (reason === "hidden") win.isVisible = () => false
    const before = win.getBounds()
    restore!()
    expect(win.getBounds()).toEqual(before)
  }
)
