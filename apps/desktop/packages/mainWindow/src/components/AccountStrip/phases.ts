import { createSignal, onCleanup } from "solid-js"

/**
 * Opening mounts the strip hidden and shows it next frame, so it transitions
 * from its closed look. Closing hides it at once and unmounts after `closeMs`
 * unless it reopens meanwhile.
 */
export function createStripPhases(opts: {
  closeMs: () => number
  nextFrame?: (cb: () => void) => void
}) {
  const nextFrame = opts.nextFrame ?? ((cb) => requestAnimationFrame(cb))
  const [mounted, setMounted] = createSignal(false)
  const [shown, setShown] = createSignal(false)
  let wanted = false
  let unmount: ReturnType<typeof setTimeout> | undefined

  const open = () => {
    wanted = true
    clearTimeout(unmount)
    setMounted(true)
    nextFrame(() => {
      if (wanted) setShown(true)
    })
  }

  const close = () => {
    wanted = false
    setShown(false)
    clearTimeout(unmount)
    const ms = opts.closeMs()
    if (ms <= 0) setMounted(false)
    else
      unmount = setTimeout(() => {
        if (!wanted) setMounted(false)
      }, ms)
  }

  onCleanup(() => clearTimeout(unmount))

  return { mounted, shown, open, close }
}
