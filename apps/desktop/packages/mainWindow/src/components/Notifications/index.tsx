import { createEffect, createSignal, For, onCleanup, Show } from "solid-js"
import type { JSX } from "solid-js"
import { Portal } from "solid-js/web"
import { useTransContext } from "@gd/i18n"
import { Button } from "@gd/ui"
import { useModal } from "@/managers/ModalsManager"
import { rspc } from "@/utils/rspcClient"
import { formatBytes } from "@/utils/formatBytes"
import adSize from "@/utils/adhelper"

// Triggered off the `gdlauncher` part of the cache (DB, temp, logs), where the
// HTTP cache bloat lives; assets, libraries and natives grow legitimately with
// installed instances. 2 GB is well above a healthy cache (typically under
// 100 MB) and small enough to show the problem early.
const GDL_BLOAT_THRESHOLD_BYTES = 2 * 1024 * 1024 * 1024

// Hidden for this session only: it comes back at the next launch until the
// player cleans up and the size drops below the threshold.
const [cacheDismissed, setCacheDismissed] = createSignal(false)

interface Notice {
  id: string
  title: string
  description: string
  action: { label: string; run: () => void }
  dismiss: () => void
}

/**
 * A yellow icon in the top bar (or the rail) while the launcher has
 * something to tell, opening the list of it. Shows nothing otherwise.
 */
export default function Notifications(props: { rail?: boolean }) {
  const [t] = useTransContext()
  const modals = useModal()
  // Same query as Settings and the cleanup dialog, so the folder walk runs
  // once and feeds all three.
  const cacheSizes = rspc.createQuery(() => ({
    queryKey: ["settings.getCacheSizes"]
  }))

  const notices = (): Notice[] => {
    const sizes = cacheSizes.data
    if (
      !sizes ||
      cacheDismissed() ||
      sizes.gdlauncher <= GDL_BLOAT_THRESHOLD_BYTES
    )
      return []
    return [
      {
        id: "cache-size",
        // The total matches Settings: launcher and Minecraft caches.
        title: t("settings:_trn_cache_storage_bloat_banner_title", {
          size: formatBytes(sizes.gdlauncher + sizes.minecraft)
        }),
        description: t("settings:_trn_cache_storage_bloat_banner_desc"),
        action: {
          label: t("settings:_trn_cache_storage_clean_up"),
          run: () => modals?.openModal({ name: "cacheCleanup" })
        },
        dismiss: () => setCacheDismissed(true)
      }
    ]
  }

  const [open, setOpen] = createSignal(false)
  const [place, setPlace] = createSignal<JSX.CSSProperties>({})
  let icon: HTMLButtonElement | undefined
  let list: HTMLElement | undefined

  const opened = () => {
    const box = icon!.getBoundingClientRect()
    if (props.rail) {
      setPlace({ left: `${box.right + 8}px`, top: `${box.top}px` })
    } else {
      // Left of the icon, level with its top. Nothing draws over the ad
      // column, so the list never reaches into it.
      const adStart =
        adSize.shouldShow && !adSize.besideNavbar
          ? window.innerWidth - adSize.width - 8
          : window.innerWidth
      const right = Math.min(box.left - 8, adStart)
      setPlace({
        right: `${window.innerWidth - right}px`,
        top: `${box.top}px`
      })
    }
    setOpen(true)
  }

  createEffect(() => {
    if (notices().length === 0) setOpen(false)
  })
  createEffect(() => {
    if (!open()) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false)
    }
    const onPointer = (event: PointerEvent) => {
      const target = event.target as Node
      if (!list?.contains(target) && !icon?.contains(target)) setOpen(false)
    }
    document.addEventListener("keydown", onKey)
    document.addEventListener("pointerdown", onPointer)
    onCleanup(() => {
      document.removeEventListener("keydown", onKey)
      document.removeEventListener("pointerdown", onPointer)
    })
  })

  return (
    <Show when={notices().length > 0}>
      <button
        ref={icon}
        type="button"
        data-gdl="nav.notifications"
        aria-label={t("app:_trn_notifications")}
        aria-expanded={open()}
        class="flex items-center justify-center rounded-md text-yellow-400 transition-colors hover:text-yellow-300"
        classList={{ "p-2": props.rail }}
        onClick={() => (open() ? setOpen(false) : opened())}
      >
        <div class="i-hugeicons:alert-circle h-6 w-6" />
      </button>
      <Show when={open()}>
        <Portal>
          <section
            ref={list}
            role="dialog"
            aria-label={t("app:_trn_notifications")}
            data-gdl="notifications"
            class="bg-darkSlate-700 text-lightSlate-50 fixed z-50 w-100 rounded-lg shadow-xl"
            style={place()}
          >
            <h2 class="m-0 px-4 pb-2 pt-3 text-sm font-semibold">
              {t("app:_trn_notifications")}
            </h2>
            <For each={notices()}>
              {(notice) => (
                <div
                  class="border-darkSlate-600 flex items-start gap-3 border-t px-4 pb-4 pt-3"
                  data-testid={`notification-${notice.id}`}
                >
                  <div class="i-hugeicons:alert-circle mt-0.5 h-5 w-5 shrink-0 text-yellow-400" />
                  <div class="flex min-w-0 flex-1 flex-col gap-1">
                    <div class="text-sm font-semibold">{notice.title}</div>
                    <div class="text-lightSlate-500 text-xs">
                      {notice.description}
                    </div>
                    <div class="mt-2">
                      <Button
                        type="primary"
                        size="small"
                        onClick={() => {
                          setOpen(false)
                          notice.action.run()
                        }}
                      >
                        {notice.action.label}
                      </Button>
                    </div>
                  </div>
                  <button
                    type="button"
                    aria-label={t("general:_trn_dismiss")}
                    class="text-lightSlate-500 hover:text-lightSlate-50 flex shrink-0 transition-colors"
                    onClick={() => notice.dismiss()}
                  >
                    <div class="i-hugeicons:cancel-01 h-4 w-4" />
                  </button>
                </div>
              )}
            </For>
          </section>
        </Portal>
      </Show>
    </Show>
  )
}
