import {
  createEffect,
  createMemo,
  createSignal,
  For,
  onCleanup,
  Show
} from "solid-js"
import { Button, TextArea } from "@gd/ui"
import { i18n } from "@gd/i18n"
import adSize from "@/utils/adhelper"
import { useModal } from "@/managers/ModalsManager"
import { rspc } from "@/utils/rspcClient"
import { useSurveyInvitation } from "./useSurveyInvitation"
import {
  activeQuestions,
  answerFor,
  compatibleAnswers,
  presentation,
  type Revision,
  type Answers
} from "@gd/core_module/survey"

export default function SurveyCard() {
  const { invitation, dismiss, attach, interacted } = useSurveyInvitation()
  return (
    <Show keyed when={invitation()}>
      {(invite) => (
        <Invitation
          survey={invite.survey}
          title={invite.title}
          dismiss={dismiss}
          attach={attach}
          interacted={interacted}
        />
      )}
    </Show>
  )
}

function Invitation(props: {
  attach: (element: HTMLElement) => void
  interacted: () => void
  survey: string
  title: string
  dismiss: () => void
}) {
  const { client } = rspc.useContext()
  const [revision, setRevision] = createSignal<Revision>()
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal("")
  const [closed, setClosed] = createSignal(false)
  const [refreshNeeded, setRefreshNeeded] = createSignal(false)
  const [sent, setSent] = createSignal(false)
  const [answers, setAnswers] = createSignal<Answers>({})
  const fields = createMemo(() =>
    activeQuestions(revision()?.definition.questions ?? [], answers())
  )
  const layout = () =>
    revision() && presentation(revision()!.definition.questions)
  let disposed = false
  onCleanup(() => {
    disposed = true
  })

  async function load() {
    const previous = revision()
    const raw = await client.query(["account.surveyDefinition", props.survey])
    if (disposed) return
    if (!raw) {
      setClosed(true)
      setError(i18n.t("library:_trn_survey_closed"))
      return
    }
    const data: Revision = JSON.parse(raw)
    if (data.survey !== props.survey || !data.definition.questions.length)
      throw Error()
    if (previous) {
      setAnswers(compatibleAnswers(previous, data, answers()))
      setError(i18n.t("library:_trn_survey_changed"))
    }
    setRevision(data)
    setRefreshNeeded(false)
  }

  async function open() {
    if (busy() || closed()) return
    props.interacted()
    setBusy(true)
    setError("")
    try {
      await load()
    } catch {
      setError(i18n.t("library:_trn_survey_failed"))
    } finally {
      setBusy(false)
    }
  }

  function change(key: string, value: string | string[]) {
    const next = { ...answers(), [key]: value }
    const kept: Answers = {}
    for (const q of activeQuestions(revision()!.definition.questions, next)) {
      const answer = answerFor(next, q.key)
      if (answer && (Array.isArray(answer) ? answer.length : answer.trim()))
        kept[q.key] = answer
    }
    setAnswers(kept)
    setError("")
  }
  async function send() {
    if (busy() || !revision() || sent() || closed() || refreshNeeded()) return
    setBusy(true)
    setError("")
    try {
      const status = await client.mutation([
        "account.submitSurvey",
        {
          survey: props.survey,
          version: revision()!.version,
          answers: answers()
        }
      ])
      if (status === 204) setSent(true)
      else if (status === 409) {
        setRefreshNeeded(true)
        await load()
      } else setError(i18n.t("library:_trn_survey_failed"))
    } catch {
      setError(i18n.t("library:_trn_survey_failed"))
    } finally {
      setBusy(false)
    }
  }
  const close = () => (
    <button
      type="button"
      class="text-lightSlate-400 hover:text-lightSlate-50 flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-md bg-transparent hover:bg-darkSlate-500"
      aria-label={i18n.t("general:_trn_close")}
      onClick={props.dismiss}
    >
      <i class="i-hugeicons:cancel-01 h-5 w-5" />
    </button>
  )
  const header = () => (
    <div class="flex items-center gap-3">
      <div class="bg-primary-500/20 text-primary-300 flex h-10 w-10 shrink-0 items-center justify-center rounded-lg">
        <i class="i-hugeicons:message-01 h-6 w-6" />
      </div>
      <div class="min-w-0 flex-1">
        <div class="break-words font-bold">
          {sent()
            ? i18n.t("library:_trn_survey_thanks")
            : (revision()?.definition.title ?? props.title)}
        </div>
        <div class="text-lightSlate-400 mt-1 text-sm">
          {i18n.t("library:_trn_survey_anonymous")}
        </div>
      </div>
      <Show when={!closed() && (!revision() || refreshNeeded())}>
        <Button type="primary" disabled={busy()} onClick={open}>
          {i18n.t(
            refreshNeeded() ? "general:_trn_retry" : "library:_trn_take_survey"
          )}
        </Button>
      </Show>
      <Show when={layout() === "browser"}>
        <Button
          type="primary"
          onClick={() => {
            window.openExternalLink(
              "https://gdlauncher.com/survey?survey=" +
                encodeURIComponent(props.survey)
            )
            props.dismiss()
          }}
        >
          {i18n.t("library:_trn_survey_browser")}
        </Button>
      </Show>
      {close()}
    </div>
  )
  const submit = () => (
    <div class="ml-auto flex justify-end">
      <Button
        type="primary"
        disabled={
          busy() ||
          closed() ||
          refreshNeeded() ||
          fields().some((q) => q.required && !answerFor(answers(), q.key))
        }
        onClick={send}
      >
        {i18n.t("library:_trn_survey_send")}
      </Button>
    </div>
  )
  const content = () => (
    <>
      {header()}
      <Show when={revision() && layout() !== "browser" && !sent()}>
        <For each={fields()}>
          {(q) => (
            <div role="group" aria-label={q.label} class="flex flex-col gap-3">
              <div class="break-words font-medium">
                {q.label}
                {q.required ? " *" : ""}
              </div>
              <Show
                when={q.kind !== "text"}
                fallback={
                  <TextArea
                    aria-label={q.label}
                    class="min-h-24 resize-y font-sans"
                    disabled={busy() || closed() || refreshNeeded()}
                    value={String(answerFor(answers(), q.key) ?? "")}
                    maxLength={q.limit ?? 500}
                    onInput={(e) => change(q.key, e.currentTarget.value)}
                  />
                }
              >
                <div
                  class={
                    layout() === "inline"
                      ? "flex flex-wrap items-center gap-2"
                      : "grid grid-cols-2 gap-2"
                  }
                >
                  <For each={q.options}>
                    {(option) => {
                      const selected = () =>
                        answerFor(answers(), q.key) === option.value
                      return (
                        <button
                          type="button"
                          aria-pressed={selected()}
                          disabled={busy() || closed() || refreshNeeded()}
                          class="cursor-pointer break-words rounded-md border border-solid px-3 py-2 text-left text-sm text-lightSlate-50"
                          classList={{
                            "bg-primary-600 border-primary-400": selected(),
                            "bg-darkSlate-600 border-darkSlate-500 hover:bg-darkSlate-500":
                              !selected()
                          }}
                          onClick={() =>
                            change(
                              q.key,
                              selected() && !q.required ? "" : option.value
                            )
                          }
                        >
                          {option.label}
                        </button>
                      )
                    }}
                  </For>
                  <Show when={layout() === "inline"}>{submit()}</Show>
                </div>
              </Show>
            </div>
          )}
        </For>
        <Show when={layout() !== "inline"}>{submit()}</Show>
      </Show>
      <Show when={error()}>
        <div role="alert" class="text-red-400 text-sm">
          {error()}
        </div>
      </Show>
    </>
  )
  return (
    <Show
      when={layout() === "dialog"}
      fallback={
        <section
          ref={props.attach}
          class="bg-darkSlate-700 border-darkSlate-600 mb-4 flex flex-col gap-4 rounded-xl border border-solid p-4"
          onMouseDown={(e) => e.stopPropagation()}
        >
          {content()}
        </section>
      }
    >
      <SurveyDialog dismiss={props.dismiss}>{content()}</SurveyDialog>
    </Show>
  )
}

function SurveyDialog(props: {
  dismiss: () => void
  children: import("solid-js").JSX.Element
}) {
  let dialog!: HTMLDialogElement
  const modals = useModal()
  // A native modal makes the launcher's overlay inert. Keep the form mounted
  // so dismissing a launcher prompt restores the survey with its draft intact.
  createEffect(() => {
    if (modals?.hasOpenModals()) {
      if (dialog.open) dialog.close()
    } else if (!dialog.open) dialog.showModal()
  })
  return (
    <dialog
      ref={dialog}
      style={{
        right: adSize.width + "px",
        "max-width": "calc(100vw - " + (adSize.width + 40) + "px)"
      }}
      aria-label={i18n.t("library:_trn_survey_anonymous")}
      class="bg-darkSlate-700 text-lightSlate-50 border-darkSlate-500 max-h-[75vh] w-[480px] rounded-xl border border-solid p-6 shadow-xl backdrop:bg-black/60"
      onCancel={props.dismiss}
      onKeyDown={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
    >
      <div class="flex flex-col gap-5">{props.children}</div>
    </dialog>
  )
}
