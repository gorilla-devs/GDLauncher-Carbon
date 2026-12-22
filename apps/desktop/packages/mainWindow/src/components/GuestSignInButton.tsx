import { useLocation } from "@solidjs/router"
import { useTransContext } from "@gd/i18n"
import { Show } from "solid-js"
import { useGDNavigate } from "@/managers/NavigationManager"
import { startGuestSignIn } from "@/pages/Login/guest"

export function GuestSignInButton(props: { iconOnly?: boolean }) {
  const [t] = useTransContext()
  const navigator = useGDNavigate()
  const location = useLocation()

  return (
    <button
      data-testid="guest-sign-in"
      class="flex cursor-pointer items-center gap-2 rounded-lg bg-darkSlate-700 px-3 py-2 text-sm text-lightSlate-50 hover:bg-darkSlate-600"
      title={t("auth:_trn_login.microsoft_action")}
      aria-label={t("auth:_trn_login.microsoft_action")}
      onClick={() =>
        navigator.navigate(
          startGuestSignIn(location.pathname + location.search)
        )
      }
    >
      <div class="i-hugeicons:microsoft h-4 w-4" />
      <Show when={!props.iconOnly}>{t("auth:_trn_login.sign_in")}</Show>
    </button>
  )
}
