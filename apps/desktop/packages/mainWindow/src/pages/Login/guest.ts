const preference = "gdl.continueAsGuest"

export function rememberGuest(enabled: boolean) {
  if (enabled) localStorage.setItem(preference, "true")
  else localStorage.removeItem(preference)
}

export function canResumeGuest(accepted: boolean, activeUuid: string | null) {
  return (
    accepted &&
    activeUuid === null &&
    localStorage.getItem(preference) === "true"
  )
}

// Only an explicit click in this renderer can request a launch. Never read an
// instance ID from a URL or persist a launch across restarts.
let pending: { path: string; instanceId?: number } | undefined

export function startGuestSignIn(path: string, instanceId?: number) {
  pending = { path, instanceId }
  return "/?guestSignIn=true"
}

export function takeGuestSignIn() {
  const request = pending
  pending = undefined
  return request
}
