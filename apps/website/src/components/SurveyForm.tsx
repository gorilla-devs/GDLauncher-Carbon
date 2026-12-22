import {
  createMemo,
  createSignal,
  For,
  onCleanup,
  onMount,
  Show
} from "solid-js"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from "../../../../packages/ui/src/Select"
import icons from "./uninstall-icons.json"

import {
  activeQuestions,
  answerFor,
  compatibleAnswers,
  type Question,
  type Answers,
  type Revision,
  type Choice
} from "../../../../packages/core_module/survey"

const request = {
  credentials: "omit",
  referrerPolicy: "no-referrer",
  cache: "no-store"
} as const
const closed = "This survey is no longer available."
const skip = { value: "", label: "Skip this question" }

function Dropdown(props: {
  question: Question
  value: string
  change: (value: string) => void
}) {
  const options = props.question.required
    ? props.question.options
    : [skip, ...props.question.options]
  return (
    <div class="return">
      <label
        id={"label-" + props.question.key}
        for={"select-" + props.question.key}
      >
        {props.question.label}
        {props.question.required ? " *" : ""}
      </label>
      <div class="return-select">
        <Select
          options={options}
          optionValue="value"
          optionTextValue="label"
          placeholder="Choose an answer"
          value={options.find((o) => o.value === props.value) ?? null}
          onChange={(o) => props.change(o?.value ?? "")}
          aria-labelledby={"label-" + props.question.key}
          itemComponent={({ item }) => (
            <SelectItem item={item}>{item.rawValue.label}</SelectItem>
          )}
        >
          <SelectTrigger id={"select-" + props.question.key}>
            <SelectValue<Choice>>
              {(state) => state.selectedOption().label}
            </SelectValue>
          </SelectTrigger>
          <SelectContent />
        </Select>
      </div>
    </div>
  )
}

export default function SurveyForm(props: {
  endpoint: string
  uninstall: boolean
}) {
  const key = props.uninstall
    ? "uninstall"
    : (new URLSearchParams(location.search).get("survey") ?? "")
  const [revision, setRevision] = createSignal<Revision>()
  const [notice, setNotice] = createSignal("Loading survey…")
  const [error, setError] = createSignal("")
  const [busy, setBusy] = createSignal(false)
  const [refreshNeeded, setRefreshNeeded] = createSignal(false)
  const [sent, setSent] = createSignal(false)
  const [answers, setAnswers] = createSignal<Answers>({})
  const [step, setStep] = createSignal(1)
  const progress = document.getElementById("progress")!
  const twoSteps = props.uninstall
  function close(message: string) {
    setNotice(message)
    setRevision(undefined)
    progress.hidden = true
  }
  let timer: number | undefined
  const controller = new AbortController()
  onCleanup(() => {
    controller.abort()
    clearInterval(timer)
  })

  async function load(previous?: Revision) {
    if (!/^[a-z][a-z0-9_-]{0,63}$/.test(key)) return close(closed)
    try {
      const res = await fetch(props.endpoint + "/" + key, {
        ...request,
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(12000)])
      })
      if (res.status === 404) return close(closed)
      if (!res.ok) throw Error()
      const data: Revision = await res.json()
      if (controller.signal.aborted) return
      clearInterval(timer)
      const expires = data.ends_on
        ? Date.parse(data.ends_on + "T00:00:00Z") + 86400000
        : Infinity
      if (Date.now() >= expires) return close(closed)
      if (data.ends_on)
        timer = window.setInterval(() => {
          if (Date.now() >= expires) {
            clearInterval(timer)
            close(closed)
          }
        }, 1000)
      setRevision(data)
      setRefreshNeeded(false)
      progress.hidden = !twoSteps
      if (previous) {
        const kept = compatibleAnswers(previous, data, answers())
        setAnswers(kept)
        go(twoSteps && kept.reason ? 2 : 1)
        setError(
          "This survey changed. We kept compatible answers. Please review them before sending."
        )
      } else progress.textContent = "Step 1 of 2"
    } catch {
      if (previous)
        setError(
          "We couldn’t refresh the survey. Your answers are still here. Please try again."
        )
      else close("We couldn’t load the survey. Please refresh to try again.")
    }
  }
  onMount(() => {
    void load()
  })
  const questions = () => revision()?.definition.questions ?? []
  const visible = (input: Answers) => activeQuestions(questions(), input)
  const fields = createMemo(() => visible(answers()).slice(twoSteps ? 1 : 0))
  function change(q: Question, value: string | string[]) {
    const next = { ...answers(), [q.key]: value }
    const active = new Set(visible(next).map((f) => f.key))
    setAnswers(
      Object.fromEntries(
        Object.entries(next).filter(([k, v]) => active.has(k) && v.length)
      )
    )
    setError("")
  }
  function go(n: number) {
    setStep(n)
    setError("")
    progress.textContent = "Step " + n + " of 2"
    document
      .querySelector<HTMLElement>("form h1")
      ?.focus({ preventScroll: true })
    window.scrollTo(0, 0)
  }
  async function submit(event: SubmitEvent) {
    event.preventDefault()
    const data = revision()
    if (!data || busy() || (twoSteps && step() === 1)) return
    if (refreshNeeded()) {
      setBusy(true)
      try {
        await load(data)
      } finally {
        setBusy(false)
      }
      return
    }
    const missing = fields().find(
      (q) =>
        q.required && !(answerFor(answers(), q.key) ?? "").toString().trim()
    )
    if (missing) {
      setError("Please answer “" + missing.label + "”")
      return
    }
    setBusy(true)
    setError("")
    try {
      const response = await fetch(props.endpoint, {
        ...request,
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          survey: key,
          version: data.version,
          answers: answers()
        }),
        signal: AbortSignal.timeout(12000)
      })
      if (response.status === 409) {
        setRefreshNeeded(true)
        await load(data)
        return
      }
      if (response.status === 429)
        return setError("Too many responses. Please try again later.")
      if (response.status !== 204) throw Error()
      setSent(true)
      progress.hidden = true
      const thanks = document.querySelector("section")!
      thanks.hidden = false
      if (twoSteps)
        for (const link of thanks.querySelectorAll<HTMLAnchorElement>(
          "[data-for]"
        )) {
          link.hidden = !link.dataset
            .for!.split(" ")
            .includes(String(answers().reason))
        }
      thanks.focus()
      window.scrollTo(0, 0)
    } catch {
      setError("We couldn’t send your feedback. Please try again.")
    } finally {
      setBusy(false)
    }
  }
  return (
    <Show when={!sent()}>
      <Show
        when={revision()}
        fallback={
          <p role="status" class="notice">
            {notice()}
          </p>
        }
      >
        {(data) => (
          <form onSubmit={submit}>
            <Show
              when={twoSteps && step() === 1}
              fallback={
                <fieldset disabled={busy() || refreshNeeded()}>
                  <h1 tabindex="-1">
                    {twoSteps
                      ? fields()[0]?.when
                        ? fields()[0].label
                        : "What made you uninstall GDLauncher?"
                      : data().definition.title}
                  </h1>
                  <p>
                    {fields().some((q) => q.required)
                      ? "Questions marked * are required."
                      : twoSteps
                        ? "All details are optional. You can send just your main reason."
                        : "All questions are optional."}
                  </p>
                  <For each={fields()}>
                    {(q, i) => {
                      const id = "answer-" + q.key
                      const title = () => q.label + (q.required ? " *" : "")
                      const value = () => answerFor(answers(), q.key) ?? ""
                      const selected = () =>
                        Array.isArray(value()) ? (value() as string[]) : []
                      return (
                        <Show
                          when={q.kind !== "select"}
                          fallback={
                            <Dropdown
                              question={q}
                              value={String(value())}
                              change={(v) => change(q, v)}
                            />
                          }
                        >
                          <fieldset class="question">
                            <Show
                              when={q.kind === "text"}
                              fallback={
                                <>
                                  <legend
                                    hidden={
                                      twoSteps &&
                                      i() === 0 &&
                                      !!q.when &&
                                      !q.required
                                    }
                                  >
                                    {title()}
                                  </legend>
                                  <div class="grid">
                                    <For each={q.options}>
                                      {(o) => (
                                        <label>
                                          <input
                                            type={
                                              q.kind === "multi"
                                                ? "checkbox"
                                                : "radio"
                                            }
                                            name={q.key}
                                            value={o.value}
                                            checked={
                                              q.kind === "multi"
                                                ? selected().includes(o.value)
                                                : value() === o.value
                                            }
                                            onChange={(e) =>
                                              change(
                                                q,
                                                q.kind === "multi"
                                                  ? e.currentTarget.checked
                                                    ? [...selected(), o.value]
                                                    : selected().filter(
                                                        (v) => v !== o.value
                                                      )
                                                  : o.value
                                              )
                                            }
                                          />
                                          {o.label}
                                        </label>
                                      )}
                                    </For>
                                    <Show
                                      when={
                                        q.kind === "single" &&
                                        !q.required &&
                                        value()
                                      }
                                    >
                                      <button
                                        type="button"
                                        onClick={() => change(q, "")}
                                      >
                                        Clear answer
                                      </button>
                                    </Show>
                                  </div>
                                </>
                              }
                            >
                              <label for={id}>{title()}</label>
                              <textarea
                                id={id}
                                rows={3}
                                maxlength={q.limit ?? 500}
                                value={String(value())}
                                onInput={(e) =>
                                  change(q, e.currentTarget.value)
                                }
                              />
                              <small>
                                Please leave out personal details, passwords and
                                logs. {q.limit ?? 500} characters max.
                              </small>
                            </Show>
                          </fieldset>
                        </Show>
                      )
                    }}
                  </For>
                  <div role="alert">{error()}</div>
                  <Show when={!refreshNeeded()}>
                    <div class="actions">
                      <Show when={twoSteps}>
                        <button type="button" onClick={() => go(1)}>
                          ← Back
                        </button>
                      </Show>
                      <button type="submit">
                        {busy() ? "Sending…" : "Send feedback"}
                      </button>
                    </div>
                  </Show>
                </fieldset>
              }
            >
              <div id="first">
                <h1 tabindex="-1">{data().definition.title}</h1>
                <p>{questions()[0].label}</p>
                <Show when={error()}>
                  <div role="alert">{error()}</div>
                </Show>
                <div class="grid">
                  <For each={questions()[0].options}>
                    {(o) => (
                      <button
                        type="button"
                        onClick={() => {
                          if (answers().reason !== o.value)
                            setAnswers({ reason: o.value })
                          go(2)
                        }}
                      >
                        <svg
                          aria-hidden="true"
                          width="21"
                          height="21"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          stroke-width="1.8"
                          stroke-linecap="round"
                          stroke-linejoin="round"
                        >
                          <path
                            d={
                              (icons as Record<string, string>)[o.value] ??
                              icons.other
                            }
                          />
                        </svg>
                        {o.label}
                        <svg
                          aria-hidden="true"
                          width="16"
                          height="16"
                          viewBox="0 0 16 16"
                          fill="none"
                          stroke="currentColor"
                          stroke-width="1.6"
                        >
                          <path d="m6 3 5 5-5 5" />
                        </svg>
                      </button>
                    )}
                  </For>
                </div>
              </div>
            </Show>
            <Show when={refreshNeeded()}>
              <div class="actions">
                <button type="submit" disabled={busy()}>
                  {busy() ? "Refreshing…" : "Retry refresh"}
                </button>
              </div>
            </Show>
          </form>
        )}
      </Show>
    </Show>
  )
}
