import { useModal } from "@/managers/ModalsManager"
import { rspc } from "@/utils/rspcClient"
import { offersForceStop, stopClock } from "@/utils/serverStop"

/**
 * The server's stop progress, read every second while stopping. The launcher
 * waits as long as it takes, so this shows it is working and offers Force stop.
 */
export function useServerStop(id: () => number, stopping: () => boolean) {
  const modalsContext = useModal()
  const progress = rspc.createQuery(() => ({
    queryKey: ["server.getServerStopProgress", id()],
    enabled: stopping(),
    refetchInterval: stopping() ? 1000 : false,
    gcTime: 0
  }))
  const current = () => (stopping() ? (progress.data ?? null) : null)
  const seconds = () => current()?.stoppingSeconds
  return {
    progress: current,
    /** "0:53", or undefined until the first reading. */
    clock: () => {
      const value = seconds()
      return value == null ? undefined : stopClock(value)
    },
    canForce: () => offersForceStop(seconds()),
    /** Opens the confirmation; nothing stops until confirmed. */
    askForceStop: (name: string) =>
      modalsContext?.openModal({ name: "forceStopServer" }, { id: id(), name })
  }
}
