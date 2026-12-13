import { Show, children, createEffect, onCleanup, onMount } from "solid-js"
import { JSX } from "solid-js/jsx-runtime"
import { useTransContext } from "@gd/i18n"
import { ModalProps, useModal, useModalStackEntry } from "."
import adSize from "@/utils/adhelper"
import { DecorationSlot } from "@/themes/DecorationSlot"
import { identityHook } from "@/themes/hooks"

interface Props extends ModalProps {
  children: JSX.Element | Element
  class?: string
  preventClose?: boolean
  // Replaces closing when the header's close button is pressed.
  onClose?: () => void
  noPadding?: boolean
  /** Content starts right under the title, for small dialogs. */
  compact?: boolean
  overflowHiddenDisabled?: boolean
  background?: JSX.Element
  height?: string
  width?: string
  scrollable?: string
}

/**
 * Lead with the decision and its consequences. Keep data-loss warnings visible
 * and put long file lists or technical details behind a disclosure.
 */
const ModalLayout = (props: Props) => {
  const c = children(() => props.children)
  const [t] = useTransContext()
  const modalsContext = useModal()
  const stackEntry = useModalStackEntry()

  // Registers the live `preventClose` prop so Escape and backdrop clicks see it;
  // a prop-only value (e.g. a busy Java dialog) has no registry entry.
  onMount(() => {
    stackEntry?.registerPreventClose(() => props.preventClose === true)
  })

  // Labelled by the title while the header shows it.
  createEffect(() => stackEntry?.setTitleShown(!props.noHeader))

  onCleanup(() => {
    stackEntry?.unregisterPreventClose()
    stackEntry?.setTitleShown(false)
  })

  return (
    <div
      class={`${props.height || ""} ${props.width || ""}`}
      classList={{
        "h-full": !props.height,
        "w-full": !props.width
      }}
      style={{
        "max-width": `calc(100vw - ${adSize.width + 40}px)`
      }}
      onClick={(e) => {
        e.stopPropagation()
      }}
    >
      <div
        data-gdl={
          stackEntry
            ? `modal ${identityHook("modal", stackEntry.name)}`
            : "modal"
        }
        class={`bg-darkSlate-700 relative isolate flex h-full min-w-0 origin-center flex-col rounded-2xl duration-100 ease-spring ${
          props.class ?? ""
        }`}
        style={{
          "max-height": "calc(100vh - 40px)",
          "overflow-wrap": "anywhere"
        }}
        classList={{
          "overflow-hidden": !props.overflowHiddenDisabled
        }}
      >
        <Show when={props.background}>{props.background}</Show>
        <Show when={!props.noHeader}>
          <div
            data-gdl="modal.header"
            class="box-border flex shrink-0 items-center justify-between gap-3 px-5 pt-3 pb-4"
          >
            <h2
              id={stackEntry?.titleId}
              data-gdl="modal.title"
              class="min-w-0 text-lg font-bold text-lightSlate-50"
            >
              {props.title}
            </h2>
            <button
              type="button"
              data-testid="modal-close"
              data-gdl="modal.close"
              aria-label={t("general:_trn_close")}
              class="text-darkSlate-300 hover:text-lightSlate-100 b-0 flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded bg-transparent p-0 press-effect active:scale-90 outline-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary-500"
              onClick={() => {
                if (!props.preventClose) {
                  if (props.onClose) props.onClose()
                  else modalsContext?.closeModal()
                }
              }}
            >
              <div class="i-hugeicons:cancel-01 h-5 w-5" />
            </button>
          </div>
        </Show>
        <div
          data-gdl="modal.body"
          class={`box-border ${
            props.scrollable ?? "overflow-auto"
          } z-10 h-full min-h-0 min-w-0`}
          classList={{
            "pt-5": !props.compact,
            "px-5 pb-6": !props.noPadding
          }}
        >
          {c()}
        </div>
        <DecorationSlot anchor="modal" />
      </div>
    </div>
  )
}

export default ModalLayout
