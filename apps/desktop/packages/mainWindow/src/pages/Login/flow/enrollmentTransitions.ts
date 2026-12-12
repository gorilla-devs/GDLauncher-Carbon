import type { FlowController } from "./types"

/**
 * Where a saved sign-in leads: back to Settings when adding or re-signing a
 * Microsoft account from there (the GDLauncher account step would only offer
 * to move a link), otherwise to the GDLauncher account step.
 */
export async function continueAfterSignIn(
  flow: FlowController,
  revision: number
) {
  if (
    flow.data.isAddingMicrosoftFromSettings &&
    !flow.data.shouldSetupGdlAfterAuth
  ) {
    await flow.exitFlow("settings", false)
    return
  }
  const gdlState = await flow.checkGDLAccount()
  if (!flow.ownsEnrollment(revision)) return
  await flow.goToStep({ type: "gdl-account", gdlAccount: gdlState })
}

/** Back returns to Settings, so only flows started there have it. */
export const gdlAccountStepHasBack = (data: {
  isAddingGdlFromSettings: boolean
  isAddingMicrosoftFromSettings: boolean
}) => data.isAddingGdlFromSettings || data.isAddingMicrosoftFromSettings

export async function completeEnrollment(flow: FlowController, flowId: string) {
  const revision = flow.captureEnrollment()
  try {
    if (!(await flow.finalizeEnrollment(flowId, revision))) return
    if (!flow.ownsEnrollment(revision)) return
    await continueAfterSignIn(flow, revision)
  } catch (error) {
    if (!flow.ownsEnrollment(revision)) return
    console.error("[EnrollingStep] Failed to finalize enrollment:", error)
    await flow.goToStep({
      type: "error",
      message: "Failed to save account. Please try again.",
      canRetry: true
    })
  }
}

export async function switchEnrollment(
  flow: FlowController,
  loading: (value: boolean) => void
) {
  let revision = flow.captureEnrollment()
  loading(true)
  try {
    const cancelled = flow.cancelEnrollment()
    // Capture the new revision before cancellation can yield to another caller.
    revision = flow.captureEnrollment()
    await cancelled
    if (!flow.ownsEnrollment(revision)) return
    const started = flow.startEnrollment("device-code")
    revision = flow.captureEnrollment()
    await started
    if (!flow.ownsEnrollment(revision)) return
    await flow.goToStep({ type: "enrolling", method: "device-code" })
  } catch (error) {
    if (!flow.ownsEnrollment(revision)) return
    throw error
  } finally {
    if (flow.ownsEnrollment(revision)) loading(false)
  }
}

export async function leaveEnrollment(flow: FlowController) {
  // Cancellation is ordered before any new begin, so leaving need not wait for it.
  void flow.cancelEnrollment()
  await flow.goToStep({ type: "auth-method" }, { direction: "backward" })
}
