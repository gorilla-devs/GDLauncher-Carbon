import { useLocation } from "@solidjs/router"
import { Trans } from "@gd/i18n"
import { Button } from "@gd/ui"
import { useGDNavigate } from "@/managers/NavigationManager"
import { startGuestSignIn } from "@/pages/Login/guest"
import { ModalProps, useModal } from ".."
import { DialogFooter } from "../DialogFooter"
import ModalLayout from "../ModalLayout"

export default function GuestSignIn(props: ModalProps) {
  const location = useLocation()
  const navigator = useGDNavigate()
  const modals = useModal()
  return (
    <ModalLayout title={props.title}>
      <div class="w-112 flex flex-col gap-6">
        <p class="m-0 text-lightSlate-300 leading-relaxed">
          <Trans key="auth:_trn_login.play_description" />
        </p>
        <DialogFooter>
          <Button type="secondary" onClick={() => modals?.closeModal()}>
            <Trans key="general:_trn_cancel" />
          </Button>
          <Button
            type="primary"
            data-testid="guest-play-sign-in"
            onClick={() => {
              const path = location.pathname
              modals?.closeModal()
              navigator.navigate(startGuestSignIn(path, props.data.id))
            }}
          >
            <div class="flex items-center gap-2">
              <i class="i-hugeicons:microsoft h-4 w-4" />
              <Trans key="auth:_trn_login.microsoft_action" />
            </div>
          </Button>
        </DialogFooter>
      </div>
    </ModalLayout>
  )
}
