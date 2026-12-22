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
  const state = { invitation, dismiss: () => setInvitation(undefined) }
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

    const ready = () =>
      !disposed &&
      document.hasFocus() &&
      document.visibilityState === "visible" &&
      !modals?.hasOpenModals()

    async function check() {
      const current = untrack(invitation)
      if (current?.ends_on && current.ends_on < utcDay()) state.dismiss()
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
        // Acknowledge only after the Library has painted the invitation.
        await new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
        )
        if (!ready()) {
          state.dismiss()
          return
        }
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
      state.dismiss()
    })
  })
  return state
}
