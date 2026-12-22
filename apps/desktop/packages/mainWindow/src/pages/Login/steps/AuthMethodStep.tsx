import { Trans } from "@gd/i18n"
import { createSignal, Show } from "solid-js"
import { Button } from "@gd/ui"
import { useFlow } from "../flow/FlowContext"

/**
 * AuthMethodStep
 *
 * Authentication method selection step.
 * Presents browser OAuth as the primary method with device code as a fallback.
 * Guest access is available only during onboarding, after accepting terms.
 * All action buttons are in the content (not footer).
 */
export function AuthMethodStep(props: { onGuest?: () => void }) {
  const [loading, setLoading] = createSignal(false)
  const flow = useFlow()

  const handleBrowserAuth = async () => {
    setLoading(true)
    try {
      await flow.startEnrollment("browser")
      await flow.goToStep({
        type: "enrolling",
        method: "browser"
      })
    } catch (error) {
      console.error("Failed to start browser auth:", error)
      setLoading(false)
    }
  }

  const handleDeviceCodeAuth = async () => {
    setLoading(true)
    try {
      await flow.startEnrollment("device-code")
      await flow.goToStep({
        type: "enrolling",
        method: "device-code"
      })
    } catch (error) {
      console.error("Failed to start device code auth:", error)
      setLoading(false)
    }
  }

  return (
    <div class="flex w-full flex-1 flex-col items-center justify-center gap-8 p-6 text-center">
      {/* Content */}
      <div class="flex flex-col items-center justify-center gap-6">
        {/* Microsoft icon */}
        <div class="bg-darkSlate-700 flex h-20 w-20 items-center justify-center rounded-2xl">
          <div class="i-hugeicons:microsoft h-12 w-12 text-lightSlate-50" />
        </div>

        {/* Description */}
        <p class="text-lightSlate-400 m-0 max-w-md text-base leading-relaxed">
          <Show
            when={props.onGuest}
            fallback={
              <Trans key="auth:_trn_login.sign_in_with_microsoft_text" />
            }
          >
            <Trans key="auth:_trn_login.guest_description" />
          </Show>
        </p>

        {/* Sign-in buttons - moved from footer */}
        <div class="flex w-full max-w-md flex-col gap-3 mt-4">
          {/* Primary: Browser OAuth */}
          <Button
            size="large"
            variant="primary"
            fullWidth
            onClick={handleBrowserAuth}
            loading={loading()}
            disabled={loading()}
          >
            <div class="i-hugeicons:microsoft h-4 w-4" />
            <Trans key="auth:_trn_login.microsoft_action" />
          </Button>

          <Show when={props.onGuest}>
            <Button
              size="large"
              type="secondary"
              fullWidth
              disabled={loading()}
              data-testid="continue-as-guest"
              onClick={() => props.onGuest?.()}
            >
              <Trans key="auth:_trn_login.guest" />
            </Button>
          </Show>

          {/* Alternative: Device Code */}
          <div class="border-darkSlate-600 flex flex-col gap-2 border-t pt-3">
            <p class="text-lightSlate-600 m-0 text-xs">
              <Trans key="auth:_trn_login.trouble_browser_signin" />
            </p>
            <button
              data-testid="login-use-device-code"
              type="button"
              class="text-primary-400 hover:text-primary-300 cursor-pointer text-sm font-medium underline disabled:cursor-not-allowed disabled:opacity-50"
              onClick={(e) => {
                e.preventDefault()
                e.stopPropagation()
                handleDeviceCodeAuth()
              }}
              disabled={loading()}
            >
              <Trans key="auth:_trn_login.use_device_code_instead" />
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
