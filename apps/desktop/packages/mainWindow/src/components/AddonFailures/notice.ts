import type { FETask, FETaskOutcome } from "@gd/core_module/bindings"
import { toast } from "@gd/ui"
import { i18n } from "@gd/i18n"
import { refusalText } from "../../utils/refusalText"

/** What only the always-mounted shell can do for a notice: open the details
 *  dialog and tell the core the player is done with the failure. */
export interface AddonFailureShell {
  openDetails: (task: FETask, title: string) => void
  forget: (taskId: number) => void
}

let shell: AddonFailureShell | undefined
const told = new Set<number>()
const forgotten = new Set<number>()

export function serveAddonFailures(served: AddonFailureShell): () => void {
  shell = served
  return () => {
    if (shell === served) shell = undefined
  }
}

export const wasTold = (taskId: number) => told.has(taskId)

const noticeId = (taskId: number) => `addon-failure-${taskId}`

/** The player's words for why a failed task failed, one per cause. */
export function failureReasons(task: FETask): string[] {
  if (task.progress.type !== "Failed") return []
  return task.progress.value.cause
    .map((cause) => refusalText(cause.code, cause.data, cause.display))
    .filter((line): line is string => !!line)
}

/**
 * Shows a failed addon task until the player closes it. One notice per task:
 * the page that started the task tells it with the addon's own name, and the
 * shell tells the ones no page is left to tell. Telling again rewords the
 * same notice. Closing it forgets the failure.
 */
export function tellAddonFailure(task: FETask, title: string) {
  if (forgotten.has(task.id)) return
  told.add(task.id)
  toast.error(title, {
    id: noticeId(task.id),
    duration: Infinity,
    description: failureReasons(task).join("\n"),
    action: {
      label: i18n.t("content:_trn_addon_failures.details"),
      onClick: () => shell?.openDetails(task, title)
    },
    onDismiss: () => forgetAddonFailure(task.id)
  })
}

/** The player is done with a failure: its notice closed or its details
 *  dialog closed. It is not told again. */
export function forgetAddonFailure(taskId: number) {
  if (forgotten.has(taskId)) return
  forgotten.add(taskId)
  shell?.forget(taskId)
}

/** A failure its own dialog already shows gets no notice. */
export function quietAddonFailure(taskId: number) {
  told.add(taskId)
  toast.dismiss(noticeId(taskId))
}

/** How a page tells the end of an attempt it followed that failed: a failed
 *  task becomes its notice; an end the core can no longer show (it was
 *  dismissed elsewhere, or the core restarted) is a plain toast. */
export function tellAttemptFailure(
  outcome: FETaskOutcome | null | undefined,
  title: string,
  message: string
) {
  if (outcome?.type === "Failed") tellAddonFailure(outcome.value, title)
  else if (message) toast.error(title, { description: message })
  else toast.error(title)
}
