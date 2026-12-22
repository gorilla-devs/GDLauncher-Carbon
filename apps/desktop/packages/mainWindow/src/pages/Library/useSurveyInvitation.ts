import {
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  untrack
} from "solid-js"
import type { SurveyInvitation } from "@gd/core_module/bindings"
import { useGlobalStore } from "@/components/GlobalStoreContext"
import { useModal } from "@/managers/ModalsManager"
import { rspc } from "@/utils/rspcClient"

// Limit background checks during navigation. Enderium handles deduplication
// across restarts, devices and survey revisions.
const nextCheck = new Map<string, number>()
const utcDay = () => new Date().toISOString().slice(0, 10)

export function useSurveyInvitation() {
  const [invitation, setInvitation] =
    createSignal<Pick<SurveyInvitation, "survey" | "title" | "ends_on">>()
  let card: HTMLElement | undefined
  let acknowledge: (() => void) | undefined
  const state = {
    invitation,
    attach: (element: HTMLElement) => {
      card = element
    },
    interacted: () => acknowledge?.(),
    dismiss: () => {
      acknowledge?.()
      setInvitation(undefined)
    }
  }
  if (__SHOWCASE_MODE__) return state
  const store = useGlobalStore()
  const modals = useModal()
  const { client } = rspc.useContext()
  const invitations = rspc.createQuery(() => ({
    queryKey: ["settings.getSurveyInvitations"]
  }))
  const account = createMemo(() => {
    if (invitations.data !== true) return
    const data = store.gdlAccount.data
    if (
      data?.status !== "valid" ||
      !data.value.isEmailVerified ||
      data.value.hasPendingDeletionRequest
    )
      return
    return data.value.microsoftOid
  })

  createEffect(() => {
    const id = account()
    if (!id) return
    let disposed = false
    let visibilityTimer: ReturnType<typeof setInterval> | undefined
    function stopWatching() {
      clearInterval(visibilityTimer)
      acknowledge = undefined
    }
    function clear() {
      stopWatching()
      setInvitation(undefined)
    }

    const ready = () =>
      !disposed &&
      document.hasFocus() &&
      document.visibilityState === "visible" &&
      !modals?.hasOpenModals()

    async function check() {
      const current = untrack(invitation)
      if (current?.ends_on && current.ends_on < utcDay()) clear()
      else if (current) return
      if (!id || !ready() || (nextCheck.get(id) ?? 0) > Date.now()) return
      // An abandoned server reservation expires after two minutes.
      nextCheck.set(id, Date.now() + 150000)
      const tomorrow = Date.parse(utcDay() + "T00:00:00Z") + 86400000
      try {
        const invite = await client.mutation(["account.claimSurveyInvitation"])
        if (!invite) {
          nextCheck.set(id, tomorrow)
          return
        }
        if (!ready() || !/^[a-z][a-z0-9_-]{0,63}$/.test(invite.survey)) return
        if (invite.ends_on && invite.ends_on < utcDay()) {
          nextCheck.set(id, tomorrow)
          return
        }
        setInvitation({
          survey: invite.survey,
          title: invite.title,
          ends_on: invite.ends_on
        })
        // A focused Library can still be scrolled past the invitation.
        // Hit testing also accounts for clipping and overlays. Stop polling
        // once the card is visible or the user explicitly acts on it.
        const confirm = async () => {
          stopWatching()
          nextCheck.set(id, tomorrow)
          for (let attempt = 0; attempt < 3 && !disposed; attempt++) {
            try {
              await client.mutation([
                "account.confirmSurveyInvitation",
                invite.reservation
              ])
              return
            } catch {
              if (attempt < 2)
                await new Promise((resolve) => setTimeout(resolve, 2000))
            }
          }
        }
        acknowledge = () => void confirm()
        const checkVisibility = () => {
          if (!ready() || !card?.isConnected || !acknowledge) return
          if (invite.ends_on && invite.ends_on < utcDay()) return clear()
          const { left, top, width, height } = card.getBoundingClientRect()
          if (
            width &&
            height &&
            card.contains(
              document.elementFromPoint(left + width / 2, top + height / 2)
            )
          )
            acknowledge()
        }
        visibilityTimer = setInterval(checkVisibility, 500)
        requestAnimationFrame(() => requestAnimationFrame(checkVisibility))
      } catch {
        // Survey delivery is optional, including on older servers.
      }
    }

    const initial = setTimeout(check, 10000)
    const interval = setInterval(check, 60000)
    onCleanup(() => {
      disposed = true
      clearTimeout(initial)
      clearInterval(interval)
      clear()
    })
  })
  return state
}
