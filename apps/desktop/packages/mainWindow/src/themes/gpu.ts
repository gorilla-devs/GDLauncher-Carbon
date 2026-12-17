// Without GPU acceleration every frame of a theme's motion is drawn on the
// CPU, so themes keep still there. WebGL names the renderer the page really
// got: no WebGL at all, or a software one, means no GPU. Electron's own
// feature status can't tell: it calls llvmpipe and SwiftShader "enabled".

export const SOFTWARE_RENDERERS =
  /swiftshader|llvmpipe|softpipe|lavapipe|basic render driver|software rasterizer/i

/** Whether a WebGL renderer name (null: no WebGL) means no GPU. */
export function isSoftwareRenderer(renderer: string | null): boolean {
  return renderer === null || SOFTWARE_RENDERERS.test(renderer)
}

// Run in a worker, and not right at startup: while the GPU process is still
// starting, the first WebGL context holds up the page for about half a
// second, worker or not. A second later it takes a few milliseconds.
const PROBE = `
let renderer = null
try {
  const gl = new OffscreenCanvas(1, 1).getContext("webgl")
  if (gl) {
    const info = gl.getExtension("WEBGL_debug_renderer_info")
    renderer = String(
      gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER)
    )
    const lose = gl.getExtension("WEBGL_lose_context")
    if (lose) lose.loseContext()
  }
} catch (e) {}
postMessage(renderer)
`

/**
 * The WebGL renderer's name, null when there is no WebGL, or undefined when
 * it couldn't be asked (then nothing is assumed).
 */
export async function probeRenderer(
  delayMs = 2_000,
  timeoutMs = 10_000
): Promise<string | null | undefined> {
  await new Promise((resolve) => setTimeout(resolve, delayMs))
  await new Promise((resolve) =>
    requestIdleCallback(resolve, { timeout: 1_000 })
  )
  return new Promise((resolve) => {
    let url: string
    let worker: Worker
    try {
      url = URL.createObjectURL(new Blob([PROBE], { type: "text/javascript" }))
      worker = new Worker(url)
    } catch {
      resolve(undefined)
      return
    }
    const done = (value: string | null | undefined) => {
      clearTimeout(timer)
      worker.terminate()
      URL.revokeObjectURL(url)
      resolve(value)
    }
    const timer = setTimeout(() => done(undefined), timeoutMs)
    worker.onmessage = (e: MessageEvent) =>
      done(typeof e.data === "string" ? e.data : null)
    worker.onerror = () => done(undefined)
  })
}
