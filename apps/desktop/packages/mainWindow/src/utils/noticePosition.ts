import { createEffect, createSignal, onCleanup } from "solid-js"

const [aside, setAside] = createSignal(0)

/**
 * Where notices appear: at the bottom left, or at the bottom right while
 * something that has its buttons at the bottom left asked for the place.
 */
export const noticePosition = () =>
  aside() > 0 ? "bottom-right" : "bottom-left"

/**
 * Keeps notices at the bottom right while `when` holds, and until the caller
 * is disposed at the latest.
 */
export function moveNoticesAside(when: () => boolean) {
  let moved = false
  const move = (next: boolean) => {
    if (next === moved) return
    moved = next
    setAside((count) => count + (next ? 1 : -1))
  }
  createEffect(() => move(when()))
  onCleanup(() => move(false))
}
