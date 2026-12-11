import { For, onCleanup } from "solid-js"
import type { FETask } from "@gd/core_module/bindings"
import { useTransContext } from "@gd/i18n"
import { Button } from "@gd/ui"
import {
  failureReasons,
  forgetAddonFailure
} from "@/components/AddonFailures/notice"
import ModalLayout from "../ModalLayout"
import { DialogFooter } from "../DialogFooter"
import { ModalProps, useModal } from ".."

export interface AddonFailureDetailsData {
  task: FETask
  title: string
}

/** The whole of one failed addon task, for a bug report. Opened from its
 *  notice, which closed; closing this forgets the failure. */
export default function AddonFailureDetails(props: ModalProps) {
  const [t] = useTransContext()
  const modals = useModal()
  const data = () => props.data as AddonFailureDetailsData
  const technical = () => {
    const progress = data().task.progress
    if (progress.type !== "Failed") return ""
    return [...progress.value.cause.map((cause) => cause.debug)]
      .concat(progress.value.backtrace ? [progress.value.backtrace] : [])
      .join("\n")
  }
  onCleanup(() => forgetAddonFailure(data().task.id))

  return (
    <ModalLayout noHeader={props.noHeader} title={data().title} width="w-150">
      <div class="flex flex-col gap-4" data-testid="addon-failure-details">
        <For each={failureReasons(data().task)}>
          {(reason) => (
            <p class="text-lightSlate-300 m-0 break-words text-sm">{reason}</p>
          )}
        </For>
        <pre class="bg-darkSlate-900 text-lightSlate-500 m-0 max-h-60 overflow-auto whitespace-pre-wrap break-words rounded-lg p-3 text-xs">
          {technical()}
        </pre>
        <DialogFooter>
          <Button onClick={() => modals?.closeModal()}>
            {t("general:_trn_close")}
          </Button>
        </DialogFooter>
      </div>
    </ModalLayout>
  )
}
