import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { render } from "solid-js/web"
import { createLoadingStep } from "./utils/loadingStep"

vi.mock("@gd/ui", () => ({ Progress: () => <div /> }))
vi.mock("@gd/i18n", () => ({ Trans: (props: any) => <span>{props.key}</span> }))
vi.mock("@/components/PatternBackground", () => ({
  default: (props: any) => <div>{props.children}</div>
}))
vi.mock("@/utils/RiveAppWrapper", () => ({ default: () => <div /> }))
vi.mock("@/gd_logo_animation.riv", () => ({ default: "" }))
import AuthLoadingOverlay from "./pages/Login/AuthLoadingOverlay"

let dispose: (() => void) | undefined
let step: ReturnType<typeof createLoadingStep>
let host: HTMLElement

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(100_000)
  host = document.createElement("div")
  document.body.append(host)
  dispose = render(() => {
    step = createLoadingStep()
    return (
      <AuthLoadingOverlay progress={0} status={step.status()} visible={true} />
    )
  }, host)
})
afterEach(() => {
  dispose?.()
  host.remove()
  vi.useRealTimers()
})

const line = () => host.querySelector("p")!.textContent

it("reads Loading... when no step has arrived", () => {
  expect(line()).toBe("Loading...")
})

it("names the update after one second, and not before", () => {
  step.accept({ step: "UpdatingData", since: Date.now() })
  vi.advanceTimersByTime(900)
  expect(line()).toBe("Loading...")
  vi.advanceTimersByTime(100)
  expect(line()).toBe("Updating your data…")
})

it("clears the text when a later step arrives", () => {
  step.accept({ step: "UpdatingData", since: Date.now() })
  vi.advanceTimersByTime(1000)
  expect(line()).toBe("Updating your data…")
  step.accept({ step: "LoadAndMigrate", since: Date.now() })
  expect(line()).toBe("Loading...")
})

it("leaves the text alone for a step it does not name", () => {
  step.accept({ step: "SomethingNew", since: Date.now() })
  vi.advanceTimersByTime(5000)
  expect(line()).toBe("Loading...")
})

it("shows at once when the step is already old", () => {
  step.accept({ step: "UpdatingData", since: Date.now() - 1500 })
  expect(line()).toBe("Updating your data…")
})

it("never shows a step that was replaced before a second", () => {
  step.accept({ step: "UpdatingData", since: Date.now() })
  vi.advanceTimersByTime(500)
  step.accept({ step: "LoadAndMigrate", since: Date.now() })
  vi.advanceTimersByTime(2000)
  expect(line()).not.toBe("Updating your data…")
})
