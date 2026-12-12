import { createSignal } from "solid-js"

/**
 * Settings > Restart app, one restart at a time. A restart can take a while
 * (a local server saving), and a second click would be refused as a second
 * runtime operation and shown as a failure, so the button is disabled while
 * `restarting()`. `failed` hears only of a restart that failed outright.
 */
export function createRestart(
  relaunch: () => Promise<unknown>,
  failed: (error: unknown) => void
) {
  const [restarting, setRestarting] = createSignal(false)
  const restart = async () => {
    if (restarting()) return
    setRestarting(true)
    try {
      await relaunch()
    } catch (error) {
      failed(error)
    } finally {
      setRestarting(false)
    }
  }
  return { restarting, restart }
}
