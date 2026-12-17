import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { createSnow, planSnow, snowSheetSize } from "./snow"

function seeded(seed: number): () => number {
  let a = seed
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// jsdom has neither canvas drawing nor the Web Animations API: record the
// animations the sheets ask for instead. Like a real one, a recorded
// animation follows the timeline, and pause() only takes hold on the next
// frame, which a hidden window never draws; seeking holds at once.
interface Recorded {
  el: Element
  keyframes: Keyframe[]
  options: KeyframeAnimationOptions
  paused: boolean
  cancelled: boolean
  start: number
  hold: number | null
  animation: Animation
}
let animations: Recorded[] = []
let timeline = 0

beforeEach(() => {
  vi.useFakeTimers()
  animations = []
  timeline = 0
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
    new Proxy({}, { get: () => () => undefined }) as never
  )
  Element.prototype.animate = function (
    this: Element,
    keyframes: Keyframe[],
    options: KeyframeAnimationOptions
  ) {
    const rec = {
      el: this,
      keyframes,
      options,
      paused: false,
      cancelled: false,
      start: timeline,
      hold: null
    } as Recorded
    rec.animation = {
      pause: () => void (rec.paused = true),
      play: () => {
        if (rec.hold !== null) rec.start = timeline - rec.hold
        rec.hold = null
        rec.paused = false
      },
      cancel: () => void (rec.cancelled = true),
      get currentTime() {
        return rec.hold ?? timeline - rec.start
      },
      set currentTime(v: number) {
        if (rec.paused) rec.hold = v
        else rec.start = timeline - v
      }
    } as unknown as Animation
    animations.push(rec)
    return rec.animation
  } as never
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  document.body.textContent = ""
})

const make = (opts: Parameters<typeof createSnow>[0] = {}) => {
  const box = document.createElement("div")
  document.body.append(box)
  const snow = createSnow(opts, box, {
    random: seeded(7),
    sprite: () => document.createElement("canvas")
  })
  return { box, snow }
}

const px = (transform: unknown) =>
  (String(transform).match(/-?[\d.]+px/g) ?? []).map((v) => parseFloat(v))
const fallsOf = () =>
  animations.filter((a) => a.el instanceof HTMLCanvasElement)

it("puts one sheet per planned sheet in the box", () => {
  const { box, snow } = make({ density: 30 })
  snow.resize(400, 300)
  const planned = planSnow({ density: 30 }, 400, 300, seeded(7))
  const canvases = box.querySelectorAll("canvas")
  expect(canvases.length).toBe(planned.length)
  for (const c of canvases) {
    expect({ width: c.width, height: c.height }).toEqual(
      snowSheetSize(400, 300, 0)
    )
  }
})

it("drops each sheet by one tile per loop, at the sheet's speed", () => {
  const { snow } = make({ density: 30 })
  snow.resize(400, 300)
  const planned = planSnow({ density: 30 }, 400, 300, seeded(7))
  const falls = fallsOf()
  expect(falls.length).toBe(planned.length)
  falls.forEach((fall, i) => {
    expect(px(fall.keyframes[0].transform)).toEqual([0, 0, 0])
    expect(px(fall.keyframes[1].transform)).toEqual([0, 300, 0])
    expect(fall.options.duration).toBeCloseTo((300 / planned[i].vy) * 1000, 6)
    expect(fall.options.iterations).toBe(Infinity)
  })
})

it("drifts sideways at the wind's speed, either way", () => {
  for (const wind of [30, -30]) {
    animations = []
    const { snow } = make({ wind })
    snow.resize(400, 300)
    const drifts = animations.filter(
      (a) => px(a.keyframes[1].transform)[0] === Math.sign(wind) * 400
    )
    expect(drifts.length).toBeGreaterThan(0)
    for (const d of drifts)
      expect(400 / ((d.options.duration as number) / 1000)).toBeCloseTo(30, 6)
  }
})

it("holds still while paused and moves again when running", () => {
  const { snow } = make()
  snow.setRunning(false)
  snow.resize(400, 300)
  expect(animations.length).toBeGreaterThan(0)
  expect(animations.every((a) => a.paused)).toBe(true)
  snow.setRunning(true)
  expect(animations.every((a) => !a.paused)).toBe(true)
  snow.setRunning(false)
  expect(animations.every((a) => a.paused)).toBe(true)
})

it("stops at once when paused, without waiting for a frame", () => {
  const { snow } = make()
  snow.resize(400, 300)
  const times = () => animations.map((a) => a.animation.currentTime as number)
  timeline += 1000
  snow.setRunning(false)
  const held = times()
  timeline += 5000
  expect(times()).toEqual(held)
  snow.setRunning(true)
  timeline += 1000
  times().forEach((t, i) => expect(t).toBeCloseTo(held[i] + 1000, 6))
})

it("redraws for a new size once resizing settles", () => {
  const { box, snow } = make()
  snow.resize(400, 300)
  const first = box.querySelector("canvas")!
  snow.resize(500, 300)
  snow.resize(600, 300)
  expect(box.querySelector("canvas")).toBe(first)
  vi.advanceTimersByTime(1000)
  const now = box.querySelector("canvas")!
  expect(now).not.toBe(first)
  expect(now.width).toBe(snowSheetSize(600, 300, 0).width)
  expect(
    animations.filter((a) => a.el === first).every((a) => a.cancelled)
  ).toBe(true)
})

it("removes its sheets and stops when destroyed", () => {
  const { box, snow } = make()
  snow.resize(400, 300)
  snow.resize(500, 300)
  snow.destroy()
  expect(box.children.length).toBe(0)
  expect(animations.every((a) => a.cancelled)).toBe(true)
  vi.advanceTimersByTime(1000)
  expect(box.children.length).toBe(0)
})
