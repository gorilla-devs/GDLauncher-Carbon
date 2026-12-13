import { Trans } from "@gd/i18n"
import { JSX } from "solid-js"
import { TextLink } from "@/components/TextLink"

/**
 * Quiet links, then secondary buttons, then the primary button on the right.
 * Wraps upwards, buttons on top.
 */
export const DialogFooter = (props: {
  children: JSX.Element
  class?: string
}) => (
  <div
    data-gdl="modal.footer"
    class={`flex shrink-0 flex-wrap-reverse items-center justify-end gap-x-6 gap-y-3${
      props.class ? ` ${props.class}` : ""
    }`}
  >
    {props.children}
  </div>
)

/** The quiet Cancel link beside a dialog's primary button. */
export const CancelLink = (props: {
  disabled?: boolean
  onClick: () => void
  ref?: (el: HTMLButtonElement) => void
}) => (
  <TextLink ref={props.ref} disabled={props.disabled} onClick={props.onClick}>
    <Trans key="general:_trn_cancel" />
  </TextLink>
)
