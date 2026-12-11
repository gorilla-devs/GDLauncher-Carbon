import { afterEach, expect, it, vi } from "vitest"
import { render } from "solid-js/web"

const c = vi.hoisted(() => ({ forget: vi.fn(), close: vi.fn() }))
vi.mock("@gd/i18n", () => ({
  useTransContext: () => [(key: string) => key],
  i18n: { t: (key: string) => key }
}))
vi.mock("@gd/ui", () => ({
  Button: (p: any) => <button onClick={p.onClick}>{p.children}</button>,
  toast: { error: vi.fn(), dismiss: vi.fn() }
}))
vi.mock("@/components/AddonFailures/notice", async (original) => ({
  ...(await original<object>()),
  forgetAddonFailure: c.forget
}))
vi.mock("../ModalLayout", () => ({
  default: (p: any) => (
    <section>
      <h2>{p.title}</h2>
      {p.children}
    </section>
  )
}))
vi.mock("..", () => ({ useModal: () => ({ closeModal: c.close }) }))

import AddonFailureDetails from "./AddonFailureDetails"

const task = {
  id: 7,
  name: { translation: "InstanceTaskInstallMod", args: {} },
  progress: {
    type: "Failed",
    value: {
      cause: [{ display: "Checksum mismatch", debug: "Caused by: reset" }],
      backtrace: "at publish"
    }
  }
}

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  document.body.textContent = ""
  c.forget.mockReset()
})

it("shows the reason and the technical text, and forgets the failure once closed", () => {
  const root = document.createElement("div")
  document.body.append(root)
  dispose = render(
    () => (
      <AddonFailureDetails
        title=""
        data={{ task, title: "Fabric API installation failed" }}
      />
    ),
    root
  )
  expect(root.querySelector("h2")!.textContent).toBe(
    "Fabric API installation failed"
  )
  expect(root.querySelector("p")!.textContent).toBe("Checksum mismatch")
  expect(root.querySelector("pre")!.textContent).toBe(
    "Caused by: reset\nat publish"
  )
  expect(c.forget).not.toHaveBeenCalled()
  dispose()
  dispose = undefined
  expect(c.forget).toHaveBeenCalledWith(7)
})
