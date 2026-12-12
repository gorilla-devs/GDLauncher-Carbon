import type { FETask, FETaskOutcome } from "@gd/core_module/bindings"
import { toast } from "@gd/ui"
import { refusalText } from "../../utils/refusalText"

/** Lets the always-mounted shell tell the core a failure was dismissed. */
export interface AddonFailureShell {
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

/** User-facing reasons, one per cause. */
export function failureReasons(task: FETask): string[] {
  if (task.progress.type !== "Failed") return []
  return task.progress.value.cause
    .map((cause) => refusalText(cause.code, cause.data, cause.display))
    .filter((line): line is string => !!line)
}

/**
 * Shows a failed addon task until closed, one notice per task. The page that
 * started it names the addon; the shell covers tasks no page reports. Calling
 * again rewords the notice; closing it forgets the failure.
 */
export function tellAddonFailure(task: FETask, title: string) {
  if (forgotten.has(task.id)) return
  told.add(task.id)
  toast.error(title, {
    id: noticeId(task.id),
    duration: Infinity,
    description: failureReasons(task).join("\n"),
    onDismiss: () => forgetAddonFailure(task.id)
  })
}

/** The notice was closed: never shown again. */
export function forgetAddonFailure(taskId: number) {
  if (forgotten.has(taskId)) return
  forgotten.add(taskId)
  shell?.forget(taskId)
}

/** For failures already shown in their own dialog. */
export function quietAddonFailure(taskId: number) {
  told.add(taskId)
  toast.dismiss(noticeId(taskId))
}

/**
 * A failed task becomes its notice; an end the core can no longer show
 * (dismissed elsewhere, or the core restarted) is a plain toast.
 */
export function tellAttemptFailure(
  outcome: FETaskOutcome | null | undefined,
  title: string,
  message: string
) {
  if (outcome?.type === "Failed") tellAddonFailure(outcome.value, title)
  else if (message) toast.error(title, { description: message })
  else toast.error(title)
}
