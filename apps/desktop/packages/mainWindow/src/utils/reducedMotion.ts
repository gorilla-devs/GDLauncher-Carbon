import { createEffect, onCleanup, type Accessor } from "solid-js"

// Apart from main's startup, so tests can run the preference effect without
// launching the app.
export function applyReducedMotion(reducedMotion: Accessor<boolean>) {
  createEffect(() => {
    document.body.classList.toggle("potato-pc", reducedMotion())
  })
  onCleanup(() => document.body.classList.remove("potato-pc"))
}
