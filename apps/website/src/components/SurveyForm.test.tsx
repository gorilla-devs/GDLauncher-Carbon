import { afterEach, expect, it, vi } from "vitest"
import { render } from "solid-js/web"
import SurveyForm from "./SurveyForm"

let dispose: () => void
afterEach(() => {
  dispose()
  vi.unstubAllGlobals()
  document.body.replaceChildren()
  history.replaceState({}, "", "/")
})

it("clears an optional radio answer along with its required follow-up", async () => {
  history.replaceState({}, "", "/survey?survey=test")
  document.body.innerHTML = '<div id="progress"></div><div id="root"></div>'
  const questions = [
    {
      key: "area",
      label: "Area",
      required: false,
      kind: "single",
      options: [{ label: "Backups", value: "backups" }]
    },
    {
      key: "detail",
      label: "Tell us why",
      required: true,
      kind: "text",
      options: [],
      when: { key: "area", value: "backups" }
    }
  ]
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            version: 1,
            survey: "test",
            definition: { title: "Feedback", questions }
          })
        )
      )
  )
  const host = document.getElementById("root")!
  dispose = render(
    () => <SurveyForm endpoint="/surveys" uninstall={false} />,
    host
  )
  await vi.waitFor(() => expect(host.querySelector("input")).toBeTruthy())
  const radio = host.querySelector("input")!
  radio.click()
  const field = host.querySelector("textarea")!
  field.value = "An answer"
  field.dispatchEvent(new Event("input", { bubbles: true }))
  Array.from(host.querySelectorAll("button"))
    .find((b) => b.textContent === "Clear answer")!
    .click()
  expect(radio.checked).toBe(false)
  expect(host.querySelector("textarea")).toBeNull()
  radio.click()
  expect(host.querySelector("textarea")?.value).toBe("")
})
