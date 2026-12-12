import { createEffect, onCleanup } from "solid-js"
import type { FETask } from "@gd/core_module/bindings"
import { useTransContext } from "@gd/i18n"
import { getTaskTranslationKey } from "@gd/i18n/helpers"
import { rspc } from "@/utils/rspcClient"
import { taskTranslationOptions } from "@/utils/taskTranslation"
import { addonInstallFailure } from "@/components/ModDownloadButton/addonInstallScope"
import { acknowledgeCapturedFailure, retainedAddonFailures } from "./controller"
import { serveAddonFailures, tellAddonFailure, wasTold } from "./notice"

/** Kinds whose `mod_name` is the addon picked; server installs put a fixed label there. */
const NAMED_BY_ADDON = ["InstanceTaskInstallMod", "InstanceTaskStageDatapack"]

/**
 * Shows a lasting notice for every failed addon task no page reported, since
 * the page that started it may be gone.
 */
export default function AddonFailures() {
  const ctx = rspc.useContext()
  const [t] = useTransContext()
  // No polling: the core invalidates this list on every task change, and the
  // client re-reads it after a reconnect.
  const tasks = rspc.createQuery(() => ({
    queryKey: ["vtask.getTasks"]
  }))

  onCleanup(
    serveAddonFailures({
      forget: (id) =>
        void acknowledgeCapturedFailure(
          id,
          (taskId) => ctx.client.query(["vtask.getTaskOutcome", taskId]),
          (taskId) => ctx.client.mutation(["vtask.dismissTask", taskId])
        ).catch((error) =>
          console.error("Could not forget an addon failure", error)
        )
    })
  )

  const title = (task: FETask) => {
    const args = "args" in task.name ? task.name.args : {}
    if (NAMED_BY_ADDON.includes(task.name.translation) && "mod_name" in args)
      return addonInstallFailure(t, String(args.mod_name))
    return t(
      getTaskTranslationKey(task.name.translation),
      taskTranslationOptions(task.name)
    )
  }

  createEffect(() => {
    for (const task of retainedAddonFailures(tasks.data ?? []))
      if (!wasTold(task.id)) tellAddonFailure(task, title(task))
  })

  return null
}
