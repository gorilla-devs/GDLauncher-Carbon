import { rgba } from "./color"

export const SNOW_DEFAULTS = {
  density: 20,
  speed: 1,
  minSize: 0.6,
  maxSize: 4.2,
  wind: 0,
  color: "255 255 255",
  layers: 3
} as const

export const MAX_FLAKES = 600

export type SnowOptions = {
  -readonly [K in keyof typeof SNOW_DEFAULTS]: (typeof SNOW_DEFAULTS)[K] extends string
    ? string
    : number
}

export function flakeCount(
  density: number,
  width: number,
  height: number
): number {
  return Math.min(
    MAX_FLAKES,
    Math.max(0, Math.round((density * width * height) / 100_000))
  )
}

// far, mid, near: [rMin, rMax, vyMin, vyMax, aMin, aMax]
const LAYER_PROFILE = [
  [0.6, 1.2, 14, 24, 0.4, 0.65],
  [1.3, 2.3, 26, 42, 0.65, 0.9],
  [2.6, 4.2, 48, 72, 0.3, 0.5]
] as const

// Cumulative share of flakes per layer, by layer count.
const LAYER_SPLIT: Record<number, readonly number[]> = {
  3: [0.55, 0.88, 1],
  2: [0.7, 1, 1],
  1: [0, 1, 1]
}

/**
 * Merges the theme's options over the defaults, ignoring unset ones. A size
 * set on one side keeps the range valid against the other side's default.
 */
export function resolveSnowOptions(
  opts: Partial<{ [K in keyof SnowOptions]: SnowOptions[K] | null | undefined }>
): SnowOptions {
  const o: SnowOptions = { ...SNOW_DEFAULTS }
  for (const key of Object.keys(SNOW_DEFAULTS) as (keyof SnowOptions)[]) {
    const v = opts[key]
    if (v !== undefined && v !== null) (o as Record<string, unknown>)[key] = v
  }
  const minSet = opts.minSize != null
  const maxSet = opts.maxSize != null
  if (minSet && !maxSet && o.minSize > o.maxSize) o.maxSize = o.minSize
  if (maxSet && !minSet && o.maxSize < o.minSize) o.minSize = o.maxSize
  return o
}

// The sprite is drawn so its solid core has the flake's radius; near flakes
// get a wide soft halo instead of the mock's per-frame shadowBlur.
const SPRITE_PX = 64
const CORE_FRACTION = [0.85, 0.85, 0.4] as const

/** Pre-renders the soft disc for one layer and colour ("R G B"). */
export function createFlakeSprite(
  layer: number,
  color: string
): CanvasImageSource {
  const canvas = document.createElement("canvas")
  canvas.width = SPRITE_PX
  canvas.height = SPRITE_PX
  const ctx = canvas.getContext("2d")
  if (!ctx) return canvas
  const half = SPRITE_PX / 2
  const core = CORE_FRACTION[Math.min(2, Math.max(0, layer))]
  const g = ctx.createRadialGradient(half, half, 0, half, half, half)
  if (layer >= 2) {
    // solid core, then a long fade out to the sprite's edge
    g.addColorStop(0, rgba(color, 1))
    g.addColorStop(core, rgba(color, 0.9))
    g.addColorStop(core + 0.15, rgba(color, 0.35))
    g.addColorStop(1, rgba(color, 0))
  } else {
    g.addColorStop(0, rgba(color, 1))
    g.addColorStop(core, rgba(color, 0.9))
    g.addColorStop(1, rgba(color, 0))
  }
  ctx.fillStyle = g
  ctx.fillRect(0, 0, SPRITE_PX, SPRITE_PX)
  return canvas
}

// Snow is drawn once onto a few sheets that the compositor moves, so it
// falls smoothly at any refresh rate without drawing a frame. Each depth
// layer gets SHEETS_PER_LAYER sheets at different speeds; a sheet holds its
// tile twice, one above the other, and slides down by one tile per loop.
const SHEETS_PER_LAYER = 3
/** Room left and right of a sheet for its sway. */
export const SNOW_MARGIN = 80

export interface SnowFlake {
  x: number
  y: number
  r: number
  alpha: number
}

export interface SnowSheet {
  layer: 0 | 1 | 2
  /** Fall speed, px per second. */
  vy: number
  /** Sideways sway of the whole sheet: distance each way and half period. */
  sway: { px: number; ms: number }
  /** Positions inside one width x height tile. */
  flakes: SnowFlake[]
}

/** The flakes of a width x height area, sorted onto sheets. */
export function planSnow(
  opts: Parameters<typeof resolveSnowOptions>[0],
  width: number,
  height: number,
  random: () => number
): SnowSheet[] {
  const o = resolveSnowOptions(opts)
  const split = LAYER_SPLIT[Math.round(o.layers)] ?? LAYER_SPLIT[3]
  const sizeScale =
    (o.maxSize - o.minSize) / (SNOW_DEFAULTS.maxSize - SNOW_DEFAULTS.minSize)
  const sheets: SnowSheet[] = []
  for (const layer of [0, 1, 2] as const) {
    const [, , v0, v1] = LAYER_PROFILE[layer]
    for (let i = 0; i < SHEETS_PER_LAYER; i++) {
      const freq = 0.4 + random() * 0.9
      const px = Math.min(
        SNOW_MARGIN,
        (8 + random() * 18 * (layer + 1)) / freq / 2
      )
      sheets.push({
        layer,
        vy: (v0 + ((i + 0.5) / SHEETS_PER_LAYER) * (v1 - v0)) * o.speed,
        sway: { px, ms: (Math.PI / freq) * 1000 },
        flakes: []
      })
    }
  }
  const count = flakeCount(o.density, width, height)
  for (let i = 0; i < count; i++) {
    const z = random()
    const layer = z < split[0] ? 0 : z < split[1] ? 1 : 2
    const [r0, r1, , , a0, a1] = LAYER_PROFILE[layer]
    const r =
      o.minSize +
      (r0 + random() * (r1 - r0) - SNOW_DEFAULTS.minSize) * sizeScale
    const sheet =
      sheets[layer * SHEETS_PER_LAYER + Math.floor(random() * SHEETS_PER_LAYER)]
    sheet.flakes.push({
      x: random() * width,
      y: random() * height,
      r,
      alpha: a0 + random() * (a1 - a0)
    })
  }
  return sheets.filter((s) => s.flakes.length > 0)
}

/** A sheet's canvas: two tiles high, two wide with wind, plus the margin. */
export function snowSheetSize(width: number, height: number, wind: number) {
  return {
    width: width * (wind !== 0 ? 2 : 1) + 2 * SNOW_MARGIN,
    height: height * 2
  }
}

/** Draws a sheet's tiles onto a canvas sized by snowSheetSize. */
export function drawSnowSheet(
  ctx: CanvasRenderingContext2D,
  sheet: SnowSheet,
  sprite: CanvasImageSource,
  width: number,
  height: number,
  wind: number
): void {
  const size = snowSheetSize(width, height, wind)
  const across = wind !== 0 ? [-width, 0, width, 2 * width] : [-width, 0, width]
  const down = [-height, 0, height, 2 * height]
  for (const f of sheet.flakes) {
    const half = f.r / CORE_FRACTION[sheet.layer]
    ctx.globalAlpha = f.alpha
    for (const dy of down) {
      const y = f.y + dy
      if (y + half < 0 || y - half > size.height) continue
      for (const dx of across) {
        const x = f.x + dx + SNOW_MARGIN
        if (x + half < 0 || x - half > size.width) continue
        ctx.drawImage(sprite, x - half, y - half, half * 2, half * 2)
      }
    }
  }
  ctx.globalAlpha = 1
}

// Window drags resize the box many times a second: redraw once it settles.
const RESIZE_SETTLE_MS = 200

const shift = (x: number, y: number) => `translate3d(${x}px, ${y}px, 0px)`

/**
 * Snow in `box`, which the caller sizes and clips. Nothing runs per frame:
 * every sheet is drawn once and moved by compositor animations, which
 * setRunning pauses in place.
 */
export function createSnow(
  opts: Parameters<typeof resolveSnowOptions>[0],
  box: HTMLElement,
  deps: {
    random(): number
    sprite(layer: number, color: string): CanvasImageSource
  }
) {
  const o = resolveSnowOptions(opts)
  const sprites: CanvasImageSource[] = []
  const spriteFor = (layer: number) =>
    (sprites[layer] ??= deps.sprite(layer, o.color))
  let animations: Animation[] = []
  let running = true
  let size = { width: 0, height: 0 }
  let pending: ReturnType<typeof setTimeout> | undefined

  const clear = () => {
    animations.forEach((a) => a.cancel())
    animations = []
    box.replaceChildren()
  }

  const loop = (
    el: Element,
    from: string,
    to: string,
    duration: number,
    extra: KeyframeAnimationOptions = {}
  ) => {
    const a = el.animate([{ transform: from }, { transform: to }], {
      duration,
      iterations: Infinity,
      easing: "linear",
      ...extra
    })
    // Paused first, so the seek below holds it there.
    if (!running) a.pause()
    a.currentTime = deps.random() * duration
    animations.push(a)
  }

  const build = (width: number, height: number) => {
    clear()
    size = { width, height }
    if (width <= 0 || height <= 0) return
    const canvasSize = snowSheetSize(width, height, o.wind)
    for (const sheet of planSnow(o, width, height, deps.random)) {
      const canvas = document.createElement("canvas")
      canvas.width = canvasSize.width
      canvas.height = canvasSize.height
      const left = (o.wind > 0 ? -width : 0) - SNOW_MARGIN
      canvas.style.cssText = `position:absolute;left:${left}px;top:${-height}px`
      const ctx = canvas.getContext("2d")
      if (ctx)
        drawSnowSheet(ctx, sheet, spriteFor(sheet.layer), width, height, o.wind)
      loop(canvas, shift(0, 0), shift(0, height), (height / sheet.vy) * 1000)

      const sway = document.createElement("div")
      sway.style.cssText = "position:absolute;inset:0"
      sway.append(canvas)
      loop(
        sway,
        shift(-sheet.sway.px, 0),
        shift(sheet.sway.px, 0),
        sheet.sway.ms,
        {
          direction: "alternate",
          easing: "ease-in-out"
        }
      )
      let outer: HTMLElement = sway
      if (o.wind !== 0) {
        const drift = document.createElement("div")
        drift.style.cssText = "position:absolute;inset:0"
        drift.append(sway)
        loop(
          drift,
          shift(0, 0),
          shift(Math.sign(o.wind) * width, 0),
          (width / Math.abs(o.wind)) * 1000
        )
        outer = drift
      }
      box.append(outer)
    }
  }

  return {
    resize(width: number, height: number) {
      clearTimeout(pending)
      if (width === size.width && height === size.height) return
      if (animations.length === 0) build(width, height)
      else pending = setTimeout(() => build(width, height), RESIZE_SETTLE_MS)
    },
    setRunning(run: boolean) {
      running = run
      for (const a of animations) {
        if (run) {
          a.play()
          continue
        }
        // pause() takes hold on the next frame, which a hidden window never
        // draws: seek to where it is now to stop it at once.
        const now = a.currentTime
        a.pause()
        if (now !== null) a.currentTime = now
      }
    },
    destroy() {
      clearTimeout(pending)
      clear()
    }
  }
}
