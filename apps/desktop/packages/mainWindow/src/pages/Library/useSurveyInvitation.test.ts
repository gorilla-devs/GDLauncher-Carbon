import { createRoot, createSignal } from "solid-js"
import { afterEach, expect, it, vi } from "vitest"
import { useSurveyInvitation } from "./useSurveyInvitation"
vi.mock("solid-js", () => {
  const browserBuild = "solid-js/dist/solid.js"
  return import(browserBuild)
})

const { mutation, toast, account, modal } = vi.hoisted(() => ({
  mutation: vi.fn(),
  toast: Object.assign(
    vi.fn(
      (_title: string, _options: { action: { onClick: () => void } }) =>
        "invite"
    ),
    { dismiss: vi.fn() }
  ),
  account: { isEmailVerified: true, microsoftOid: "account" },
  modal: vi.fn(() => false)
}))
vi.mock("@gd/ui", () => ({ toast }))
vi.mock("@gd/i18n", () => ({ i18n: { t: (key: string) => key } }))
const [enabled, setEnabled] = createSignal<boolean | undefined>(true)
vi.mock("@/utils/rspcClient", () => ({
  rspc: {
    createQuery: () => ({
      get data() {
        return enabled()
      }
    }),
    useContext: () => ({ client: { mutation } })
  }
}))
vi.mock("@/components/GlobalStoreContext", () => ({
  useGlobalStore: () => ({
    gdlAccount: { data: { status: "valid", value: account } }
  })
}))
vi.mock("@/managers/ModalsManager", () => ({
  useModal: () => ({ hasOpenModals: modal })
}))

function mount() {
  vi.useFakeTimers()
  vi.stubGlobal("__SHOWCASE_MODE__", false)
  vi.stubGlobal("requestAnimationFrame", (cb: () => void) => cb())
  vi.stubGlobal("document", {
    hasFocus: () => true,
    visibilityState: "visible"
  })
  vi.stubGlobal("window", { openExternalLink: vi.fn() })
  return createRoot((dispose) => {
    useSurveyInvitation()
    return dispose
  })
}
afterEach(() => {
  setEnabled(true)
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

it("waits for dialogs, checks once per day and opens only the anonymous link on click", async () => {
  account.microsoftOid = "first"
  modal.mockReturnValueOnce(true)
  mutation.mockResolvedValue({
    survey: "library",
    reservation: "receipt",
    title: "Library feedback"
  })
  const dispose = mount()
  vi.setSystemTime(new Date("2026-01-01T10:00:00Z"))
  await vi.advanceTimersByTimeAsync(10000)
  expect(mutation).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(120000)
  expect(mutation).toHaveBeenCalledTimes(2)
  expect(mutation).toHaveBeenLastCalledWith([
    "account.confirmSurveyInvitation",
    "receipt"
  ])
  expect(toast).toHaveBeenCalledTimes(1)
  expect(window.openExternalLink).not.toHaveBeenCalled()
  const [, options] = toast.mock.calls[0]
  options.action.onClick()
  expect(window.openExternalLink).toHaveBeenCalledWith(
    "https://gdlauncher.com/survey?survey=library"
  )
  dispose()
  expect(toast.dismiss).toHaveBeenCalledWith("invite")
})

it("suppresses late responses when leaving the library", async () => {
  account.microsoftOid = "second"
  mutation.mockResolvedValue({
    survey: "library",
    reservation: "receipt",
    title: "Feedback"
  })
  const dispose = mount()
  vi.advanceTimersByTime(10000)
  dispose()
  await Promise.resolve()
  expect(mutation).toHaveBeenCalledOnce()
  expect(toast).not.toHaveBeenCalled()
})

it("skips unverified accounts", async () => {
  account.microsoftOid = "unverified"
  account.isEmailVerified = false
  const dispose = mount()
  await vi.advanceTimersByTimeAsync(61000)
  dispose()
  account.isEmailVerified = true
  expect(mutation).not.toHaveBeenCalled()
})

it("ignores expired invitations and checks again on the next UTC day", async () => {
  account.microsoftOid = "returning"
  mutation
    .mockResolvedValueOnce({
      survey: "library",
      title: "Expired",
      ends_on: "2025-12-31"
    })
    .mockResolvedValueOnce(null)
  const dispose = mount()
  vi.setSystemTime(new Date("2026-01-01T23:59:30Z"))
  await vi.advanceTimersByTimeAsync(61000)
  dispose()
  expect(mutation).toHaveBeenCalledTimes(2)
  expect(toast).not.toHaveBeenCalled()
})

it("makes no requests while loading or opted out and dismisses a visible invitation on opt-out", async () => {
  account.microsoftOid = "device"
  mutation.mockResolvedValue({
    survey: "library",
    reservation: "receipt",
    title: "Feedback"
  })
  setEnabled(undefined)
  const dispose = mount()
  await vi.advanceTimersByTimeAsync(61000)
  setEnabled(false)
  await vi.advanceTimersByTimeAsync(61000)
  expect(mutation).not.toHaveBeenCalled()
  setEnabled(true)
  await vi.advanceTimersByTimeAsync(10000)
  expect(mutation).toHaveBeenCalledTimes(2)
  setEnabled(false)
  expect(toast.dismiss).toHaveBeenCalledWith("invite")
  dispose()
})

it("retries after an unseen reservation expires", async () => {
  account.microsoftOid = "retry"
  mutation
    .mockRejectedValueOnce(new Error("timeout"))
    .mockResolvedValueOnce({
      survey: "library",
      reservation: "fresh",
      title: "Feedback"
    })
    .mockResolvedValueOnce(null)
  const dispose = mount()
  await vi.advanceTimersByTimeAsync(181000)
  expect(toast).toHaveBeenCalledOnce()
  expect(mutation).toHaveBeenLastCalledWith([
    "account.confirmSurveyInvitation",
    "fresh"
  ])
  dispose()
})
