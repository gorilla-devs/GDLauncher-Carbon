import type { FETask, FETaskOutcome } from "@gd/core_module/bindings"

// The core keeps a failure until the player is done with it: its notice or
// its details dialog closed, or a retry.
export function retainedAddonFailures(tasks: readonly FETask[]): FETask[] {
  return tasks.filter(
    (task) =>
      task.progress.type === "Failed" &&
      [
        "InstanceTaskInstallMod",
        "InstanceTaskStageDatapack",
        "InstanceTaskInstallWorldCopy",
        "InstanceTaskDuplicateWorld",
        "ServerTaskInstallMod"
      ].includes(task.name.translation)
  )
}

export async function acknowledgeCapturedFailure(
  taskId: number,
  read: (id: number) => Promise<FETaskOutcome>,
  dismiss: (id: number) => Promise<unknown>
): Promise<void> {
  const outcome = await read(taskId)
  if (outcome.type === "Dismissed") return
  if (outcome.type !== "Failed")
    throw new Error("This attempt is not a retained failure")
  await dismiss(taskId)
}

/** Retry is explicit acknowledgement of the captured failed attempt, before
 * another attempt is accepted. Read/dismiss failures do not start a retry. */
export async function retryCapturedAddonFailure(
  taskId: number | null,
  read: (id: number) => Promise<FETaskOutcome>,
  dismiss: (id: number) => Promise<unknown>,
  retry: () => Promise<void>
): Promise<void> {
  if (taskId !== null) await acknowledgeCapturedFailure(taskId, read, dismiss)
  await retry()
}
