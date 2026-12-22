import { afterEach, beforeAll, expect, it, vi } from "vitest"
import { createSignal } from "solid-js"
import { render } from "solid-js/web"
import SurveyCard from "./SurveyCard"

const [modalCount, setModalCount] = createSignal(0)
vi.mock("@/managers/ModalsManager", () => ({
  useModal: () => ({ hasOpenModals: () => modalCount() > 0 })
}))

const client = vi.hoisted(() => ({ query: vi.fn(), mutation: vi.fn() }))
const dismiss = vi.hoisted(() => vi.fn())
vi.mock("@/utils/adhelper", () => ({ default: { width: 0 } }))
vi.mock("@gd/ui", async () => ({
  Button: (await import("@/test/uiBasic.fixture")).Button,
  TextArea: (await vi.importActual<typeof import("@gd/ui")>("@gd/ui")).TextArea
}))
vi.mock("@gd/i18n", () => ({ i18n: { t: (key: string) => key } }))
vi.mock("@/utils/rspcClient", () => ({
  rspc: { useContext: () => ({ client }) }
}))
vi.mock("./useSurveyInvitation", () => ({
  useSurveyInvitation: () => ({
    invitation: () => ({ survey: "library", title: "Library feedback" }),
    attach: vi.fn(),
    interacted: vi.fn(),
    dismiss
  })
}))

// jsdom exposes the open attribute but lacks the native dialog methods.
beforeAll(() => {
  const proto = HTMLDialogElement.prototype
  if (typeof proto.showModal === "function") return
  proto.showModal = function () {
    this.open = true
  }
  proto.close = function () {
    this.open = false
  }
  return () => {
    Reflect.deleteProperty(proto, "showModal")
    Reflect.deleteProperty(proto, "close")
  }
})

let dispose: () => void
function mount(kind = "single") {
  const host = document.createElement("div")
  document.body.append(host)
  client.query.mockResolvedValue(
    JSON.stringify({
      survey: "library",
      version: 2,
      definition: {
        questions: [
          {
            key: "area",
            label: "Which area?",
            required: true,
            kind,
            options: [{ label: "Backups", value: "backups" }]
          }
        ]
      }
    })
  )
  client.mutation.mockResolvedValue(204)
  dispose = render(() => <SurveyCard />, host)
  const button = (text: string) =>
    Array.from(host.querySelectorAll("button")).find(
      (b) => b.textContent === text
    )!
  return { host, button }
}
afterEach(() => {
  dispose()
  setModalCount(0)
  document.body.replaceChildren()
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})

it("dismisses without fetching questions or sending answers", () => {
  const { host } = mount()
  host
    .querySelector<HTMLButtonElement>("[aria-label='general:_trn_close']")!
    .click()
  expect(dismiss).toHaveBeenCalledOnce()
  expect(client.query).not.toHaveBeenCalled()
  expect(client.mutation).not.toHaveBeenCalled()
})

it("waits for opt-in and explicit submission and sends only answer data", async () => {
  const { host, button } = mount()
  expect(host.textContent).not.toContain("Which area?")
  button("library:_trn_take_survey").click()
  await vi.waitFor(() => expect(button("Backups")).toBeTruthy())
  expect(button("library:_trn_survey_send").disabled).toBe(true)
  button("Backups").click()
  expect(client.mutation).not.toHaveBeenCalled()
  button("library:_trn_survey_send").click()
  expect(client.mutation).toHaveBeenCalledWith([
    "account.submitSurvey",
    { survey: "library", version: 2, answers: { area: "backups" } }
  ])
  await vi.waitFor(() =>
    expect(host.textContent).toContain("library:_trn_survey_thanks")
  )
})

it("asks before opening an external survey", async () => {
  const open = vi.fn()
  vi.stubGlobal("openExternalLink", open)
  const { button } = mount("multi")
  button("library:_trn_take_survey").click()
  await vi.waitFor(() =>
    expect(button("library:_trn_survey_browser")).toBeTruthy()
  )
  expect(open).not.toHaveBeenCalled()
  button("library:_trn_survey_browser").click()
  expect(open).toHaveBeenCalledWith(
    "https://gdlauncher.com/survey?survey=library"
  )
})

it("uses the themed text field and submits the typed answer", async () => {
  const { host, button } = mount("text")
  button("library:_trn_take_survey").click()
  await vi.waitFor(() => expect(host.querySelector("textarea")).toBeTruthy())
  const field = host.querySelector("textarea")!
  expect(field.classList.contains("focus-visible:outline-primary-500")).toBe(
    true
  )
  expect(field.maxLength).toBe(500)
  field.value = "Scheduled backups"
  field.dispatchEvent(new Event("input", { bubbles: true }))
  button("library:_trn_survey_send").click()
  expect(client.mutation).toHaveBeenCalledWith([
    "account.submitSurvey",
    { survey: "library", version: 2, answers: { area: "Scheduled backups" } }
  ])
})

async function openAnsweredSurvey() {
  const view = mount()
  view.button("library:_trn_take_survey").click()
  await vi.waitFor(() => expect(view.button("Backups")).toBeTruthy())
  view.button("Backups").click()
  client.mutation.mockResolvedValueOnce(409)
  return view
}

it("keeps compatible answers after a conflict and requires another explicit send", async () => {
  const { host, button } = await openAnsweredSurvey()
  const updated = JSON.parse(await client.query.mock.results[0].value)
  updated.version = 3
  updated.definition.questions[0].label = "Updated question"
  client.query.mockResolvedValueOnce(JSON.stringify(updated))
  button("library:_trn_survey_send").click()
  await vi.waitFor(() =>
    expect(host.textContent).toContain("library:_trn_survey_changed")
  )
  expect(host.textContent).toContain("Updated question")
  expect(button("Backups").getAttribute("aria-pressed")).toBe("true")
  expect(client.mutation).toHaveBeenCalledOnce()
  button("library:_trn_survey_send").click()
  expect(client.mutation).toHaveBeenLastCalledWith([
    "account.submitSurvey",
    { survey: "library", version: 3, answers: { area: "backups" } }
  ])
})

it("blocks stale submissions while retrying a failed refresh and after closure", async () => {
  const { host, button } = await openAnsweredSurvey()
  client.query
    .mockRejectedValueOnce(Error("offline"))
    .mockResolvedValueOnce(null)
  button("library:_trn_survey_send").click()
  await vi.waitFor(() =>
    expect(host.textContent).toContain("library:_trn_survey_failed")
  )
  expect(button("library:_trn_survey_send").disabled).toBe(true)
  button("general:_trn_retry").click()
  await vi.waitFor(() =>
    expect(host.textContent).toContain("library:_trn_survey_closed")
  )
  expect(button("library:_trn_survey_send").disabled).toBe(true)
  expect(button("general:_trn_retry")).toBeUndefined()
  expect(client.mutation).toHaveBeenCalledOnce()
})

it("treats an unanswered constructor question as empty when another answer changes", async () => {
  const { host, button } = mount()
  client.query.mockResolvedValueOnce(
    JSON.stringify({
      survey: "library",
      version: 2,
      definition: {
        questions: [
          {
            key: "constructor",
            kind: "text",
            label: "Notes",
            required: false,
            options: []
          },
          {
            key: "area",
            kind: "single",
            label: "Area",
            required: true,
            options: [{ label: "Backups", value: "backups" }]
          }
        ]
      }
    })
  )
  button("library:_trn_take_survey").click()
  await vi.waitFor(() => expect(host.querySelector("textarea")?.value).toBe(""))
  button("Backups").click()
  button("library:_trn_survey_send").click()
  expect(client.mutation).toHaveBeenCalledWith([
    "account.submitSurvey",
    { survey: "library", version: 2, answers: { area: "backups" } }
  ])
})

it("yields to launcher prompts and resumes with the draft after the last closes", async () => {
  const { host, button } = mount("text")
  button("library:_trn_take_survey").click()
  await vi.waitFor(() => expect(host.querySelector("dialog")?.open).toBe(true))
  const dialog = host.querySelector("dialog")!
  const field = dialog.querySelector("textarea")!
  field.value = "Keep this draft"
  field.dispatchEvent(new Event("input", { bubbles: true }))

  setModalCount(1)
  expect(dialog.open).toBe(false)
  setModalCount(2)
  setModalCount(1)
  expect(dialog.open).toBe(false)
  setModalCount(0)
  expect(dialog.open).toBe(true)
  expect(dialog.querySelector("textarea")?.value).toBe("Keep this draft")
  expect(dismiss).not.toHaveBeenCalled()
  expect(client.query).toHaveBeenCalledOnce()
  expect(client.mutation).not.toHaveBeenCalled()
  button("library:_trn_survey_send").click()
  expect(client.mutation).toHaveBeenCalledWith([
    "account.submitSurvey",
    { survey: "library", version: 2, answers: { area: "Keep this draft" } }
  ])
})

it("waits for a prompt opened while the questions were loading", async () => {
  const { host, button } = mount("text")
  button("library:_trn_take_survey").click()
  setModalCount(1)
  await vi.waitFor(() => expect(host.querySelector("dialog")?.open).toBe(false))
  setModalCount(0)
  expect(host.querySelector("dialog")?.open).toBe(true)
})
