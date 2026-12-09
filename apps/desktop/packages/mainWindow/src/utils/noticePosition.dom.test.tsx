import { afterEach, expect, it } from "vitest"
import { createRoot, createSignal } from "solid-js"
import { render } from "solid-js/web"
import { toast, Toaster } from "somoto"
import { moveNoticesAside, noticePosition } from "./noticePosition"

// The sign-in panel has its buttons at the bottom left, where notices are.
const disposers: (() => void)[] = []
afterEach(() => {
  disposers.splice(0).forEach((dispose) => dispose())
  toast.dismiss()
  document.body.textContent = ""
})
const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}
/** The side of the window the notice is drawn on. */
async function side() {
  await flush()
  return document
    .querySelector("[data-somoto-toaster]")
    ?.getAttribute("data-x-position")
}
function screen() {
  const container = document.createElement("div")
  document.body.append(container)
  disposers.push(
    render(() => <Toaster position={noticePosition()} />, container)
  )
  toast("Update v2.0.51 ready to install", { duration: Infinity })
}
/** A panel that asks notices to keep clear of it while `shown`. */
function panel(shown: () => boolean) {
  let dispose!: () => void
  createRoot((d) => {
    dispose = d
    moveNoticesAside(shown)
  })
  disposers.push(dispose)
  return dispose
}

it("a notice is at the bottom left", async () => {
  screen()
  expect(noticePosition()).toBe("bottom-left")
  expect(await side()).toBe("left")
})
it("a notice is at the bottom right while the sign-in panel shows, and back once it left", async () => {
  screen()
  const [shown, setShown] = createSignal(false)
  panel(shown)
  expect(await side()).toBe("left")
  setShown(true)
  expect(await side()).toBe("right")
  setShown(false)
  expect(await side()).toBe("left")
})
it("a panel removed while it shows gives the place back", async () => {
  screen()
  const remove = panel(() => true)
  expect(await side()).toBe("right")
  remove()
  expect(await side()).toBe("left")
})
it("two panels at once keep notices aside until both have left", async () => {
  screen()
  const first = panel(() => true)
  const second = panel(() => true)
  first()
  expect(await side()).toBe("right")
  second()
  expect(await side()).toBe("left")
})
