/**
 * The question asked before GDLauncher goes back to an older release.
 *
 * A build from the beta or alpha channel whose Release Channel is set lower
 * can find that channel's latest release older than itself. Installing it is
 * going back, so the updater asks first, and the modal manager shows the
 * question. Not answering, or closing it, leaves everything as it was.
 */
import type { FEReleaseChannel } from "@gd/core_module/bindings"
import type { NamespacedTranslationKey } from "@gd/i18n"
import type { ConfirmChoiceData } from "@/managers/ModalsManager/modals/ConfirmChoice"

export interface OlderReleaseQuestion {
  /** The older release the channel would install. */
  version: string
  channel: FEReleaseChannel
  /** Called when the user agrees to go back. */
  confirm: () => void
}

const OLDER_RELEASE_QUESTION_EVENT = "gdl:older-release-question"

/** The modal manager shows each question it is handed. */
export function listenOlderReleaseQuestion(
  callback: (question: OlderReleaseQuestion) => void
) {
  const handler = (event: Event) =>
    callback((event as CustomEvent<OlderReleaseQuestion>).detail)
  window.addEventListener(OLDER_RELEASE_QUESTION_EVENT, handler)
  return () => window.removeEventListener(OLDER_RELEASE_QUESTION_EVENT, handler)
}

/** With nothing listening nobody can agree, so nothing goes back. */
export function askOlderRelease(question: OlderReleaseQuestion) {
  window.dispatchEvent(
    new CustomEvent(OLDER_RELEASE_QUESTION_EVENT, { detail: question })
  )
}

/** The question as the dialog shows it. `current` is this build's version. */
export function olderReleaseChoice(
  question: OlderReleaseQuestion,
  t: (
    key: NamespacedTranslationKey,
    options?: Record<string, string>
  ) => string,
  current: string
): ConfirmChoiceData {
  return {
    title: t("app:_trn_update_older_title", { version: question.version }),
    message: t("app:_trn_update_older_text", {
      channel: t(`settings:_trn_release_channel_${question.channel}`),
      current
    }),
    confirmLabel: t("app:_trn_update_older_confirm", {
      version: question.version
    }),
    onConfirm: question.confirm
  }
}
