import { createSignal, onCleanup } from "solid-js"

export interface CoreStep {
  step: string
  since: number
}

/** How long a migration has to run before the loading screen says so. */
const SHOW_AFTER_MS = 1000

/**
 * Turns the startup steps into the one worth naming on the loading screen:
 * "UpdatingData" once it has been current for a second (counted from when the
 * main process saw it), null before that and as soon as any later step arrives.
 */
export const createLoadingStep = () => {
  const [named, setNamed] = createSignal<"UpdatingData" | null>(null)
  let timer: ReturnType<typeof setTimeout> | undefined
  let current = -Infinity

  const stop = () => {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
  }

  const accept = (next: CoreStep) => {
    // A buffered answer can arrive after a newer live event.
    if (next.since < current) return
    current = next.since
    stop()
    if (next.step !== "UpdatingData") {
      setNamed(null)
      return
    }
    const wait = SHOW_AFTER_MS - (Date.now() - next.since)
    if (wait <= 0) setNamed("UpdatingData")
    else {
      setNamed(null)
      timer = setTimeout(() => setNamed("UpdatingData"), wait)
    }
  }

  onCleanup(stop)
  return { status: named, accept }
}
