import { createRoot, createSignal } from "solid-js"
import { afterEach, expect, it, vi } from "vitest"
import { useSurveyInvitation } from "./useSurveyInvitation"
vi.mock("solid-js", () => {
  const browserBuild = "solid-js/dist/solid.js"
  return import(browserBuild)
})

const { mutation, account, modal } = vi.hoisted(() => ({
  mutation: vi.fn(),
  account: { isEmailVerified: true, microsoftOid: "account" },
  modal: vi.fn(() => false)
}))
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

let state: ReturnType<typeof useSurveyInvitation>
let visible = true
function mount() {
  visible = true
  const card = {
    isConnected: true,
    contains: (element: unknown): boolean => element === card,
    getBoundingClientRect: () => ({
      left: 0,
      top: visible ? 40 : -150,
      width: 200,
      height: 80
    })
  }
  vi.useFakeTimers()
  vi.stubGlobal("__SHOWCASE_MODE__", false)
  vi.stubGlobal("requestAnimationFrame", (cb: () => void) => cb())
  vi.stubGlobal("document", {
    hasFocus: () => true,
    elementFromPoint: (_x: number, y: number) => (y >= 0 ? card : null),
    visibilityState: "visible"
  })
  vi.stubGlobal("window", { openExternalLink: vi.fn() })
  return createRoot((dispose) => {
    state = useSurveyInvitation()
    state.attach(card as unknown as HTMLElement)
    return dispose
  })
}
afterEach(() => {
  setEnabled(true)
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

it("waits for dialogs, checks once per day and keeps the card visible until dismissed", async () => {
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
  expect(state.invitation()).toMatchObject({
    survey: "library",
    title: "Library feedback"
  })
  expect(state.invitation()).not.toHaveProperty("reservation")
  expect(window.openExternalLink).not.toHaveBeenCalled()
  state.dismiss()
  await vi.advanceTimersByTimeAsync(60000)
  expect(mutation).toHaveBeenCalledTimes(2)
  expect(state.invitation()).toBeUndefined()
  dispose()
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
  expect(state.invitation()).toBeUndefined()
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
  expect(state.invitation()).toBeUndefined()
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
  expect(state.invitation()).toBeUndefined()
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
  expect(state.invitation()?.survey).toBe("library")
  expect(mutation).toHaveBeenLastCalledWith([
    "account.confirmSurveyInvitation",
    "fresh"
  ])
  dispose()
})

it("waits for the card to scroll into view and the modal to close", async () => {
  account.microsoftOid = "scrolled"
  mutation.mockResolvedValue({
    survey: "library",
    reservation: "receipt",
    title: "Feedback"
  })
  const dispose = mount()
  visible = false
  await vi.advanceTimersByTimeAsync(15000)
  expect(mutation).toHaveBeenCalledOnce()
  modal.mockReturnValue(true)
  visible = true
  await vi.advanceTimersByTimeAsync(1000)
  expect(mutation).toHaveBeenCalledOnce()
  modal.mockReturnValue(false)
  await vi.advanceTimersByTimeAsync(1500)
  expect(mutation).toHaveBeenCalledTimes(2)
  expect(mutation).toHaveBeenLastCalledWith([
    "account.confirmSurveyInvitation",
    "receipt"
  ])
  dispose()
})

it("leaves an offscreen invitation unconfirmed on navigation", async () => {
  account.microsoftOid = "offscreen"
  mutation.mockResolvedValue({
    survey: "library",
    reservation: "receipt",
    title: "Feedback"
  })
  const dispose = mount()
  visible = false
  await vi.advanceTimersByTimeAsync(11000)
  dispose()
  visible = true
  await vi.advanceTimersByTimeAsync(1000)
  expect(mutation).toHaveBeenCalledOnce()
})
