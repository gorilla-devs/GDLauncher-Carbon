import { afterEach, expect, it, vi } from "vitest"
import { render } from "solid-js/web"
import { BaseTile } from "./index"

vi.mock("@gd/ui", async () => {
  const fixture = await import("@/test/uiFormsRealButton.fixture")
  return { ...fixture, PRESS_CLASSES_LIGHT: "" }
})
vi.mock("@gd/i18n", () => ({
  Trans: (p: any) => <span>{p.key}</span>,
  useTransContext: () => [(k: string) => k]
}))
vi.mock("@gd/i18n/helpers", () => ({ getTaskTranslationKey: (k: string) => k }))

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.textContent = ""
})

const mount = (props: { isInvalid: boolean; needsNewerVersion?: boolean }) => {
  const root = document.createElement("div")
  document.body.append(root)
  dispose = render(
    () => (
      <BaseTile
        name="Create: Astral"
        size={2}
        isLoading={false}
        isWaiting={false}
        isRunning={false}
        isBusy={false}
        isDeleting={false}
        isInvalid={props.isInvalid}
        needsNewerVersion={props.needsNewerVersion}
        isMultiSelected={false}
        showCheckbox={false}
        decorationKey="instance:1"
        isDragging={false}
        isDragActive={false}
        canDrag={false}
        shouldSetViewTransition={false}
        viewTransitionPrefix="synthetic"
        playButtonContent="Play"
        infoContent="Info"
      />
    ),
    root
  )
  return root.textContent ?? ""
}

it("an invalid tile says the instance is invalid or corrupted", () => {
  const text = mount({ isInvalid: true })
  expect(text).toContain("instances:_trn_error_invalid")
  expect(text).not.toContain("instances:_trn_error_newer_format")
})

it("an invalid tile that only needs a newer launcher says so instead", () => {
  const text = mount({ isInvalid: true, needsNewerVersion: true })
  expect(text).toContain("instances:_trn_error_newer_format")
  expect(text).not.toContain("instances:_trn_error_invalid")
})

it("a tile that is not invalid says neither", () => {
  const text = mount({ isInvalid: false })
  expect(text).not.toContain("instances:_trn_error_invalid")
  expect(text).not.toContain("instances:_trn_error_newer_format")
})
