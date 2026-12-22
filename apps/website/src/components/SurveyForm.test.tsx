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
    vi.fn().mockResolvedValueOnce(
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

it("retries only the definition after a conflict and preserves a constructor answer", async () => {
  history.replaceState({}, "", "/survey?survey=test")
  document.body.innerHTML =
    '<div id="progress"></div><div id="root"></div><section hidden></section>'
  vi.stubGlobal("scrollTo", vi.fn())
  const revision = (version: number) =>
    Response.json({
      survey: "test",
      version,
      definition: {
        title: "Feedback",
        questions: [
          {
            key: "constructor",
            kind: "text",
            required: true,
            label: "Details",
            options: []
          }
        ]
      }
    })
  const request = vi
    .fn()
    .mockResolvedValueOnce(revision(1))
    .mockResolvedValueOnce(new Response(null, { status: 409 }))
    .mockRejectedValueOnce(Error("offline"))
    .mockResolvedValueOnce(revision(2))
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
  vi.stubGlobal("fetch", request)
  const host = document.getElementById("root")!
  dispose = render(
    () => <SurveyForm endpoint="/surveys" uninstall={false} />,
    host
  )
  const submit = () =>
    host.querySelector<HTMLButtonElement>('button[type="submit"]')!.click()
  await vi.waitFor(() => expect(host.querySelector("textarea")?.value).toBe(""))
  submit()
  expect(request).toHaveBeenCalledOnce()
  const field = host.querySelector("textarea")!
  field.value = "Keep me"
  field.dispatchEvent(new Event("input", { bubbles: true }))
  submit()
  await vi.waitFor(() => expect(host.textContent).toContain("Retry refresh"))
  expect(field.matches(":disabled")).toBe(true)
  submit()
  await vi.waitFor(() =>
    expect(host.textContent).toContain("This survey changed")
  )
  expect(
    request.mock.calls.map(([, options]) => options.method ?? "GET")
  ).toEqual(["GET", "POST", "GET", "GET"])
  expect(host.querySelector("textarea")?.value).toBe("Keep me")
  submit()
  expect(JSON.parse(request.mock.calls[4][1].body)).toEqual({
    survey: "test",
    version: 2,
    answers: { constructor: "Keep me" }
  })
  await vi.waitFor(() => expect(host.querySelector("form")).toBeNull())
})
