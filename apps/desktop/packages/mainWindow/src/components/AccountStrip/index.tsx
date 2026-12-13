import { useLocation } from "@solidjs/router"
import { useTransContext } from "@gd/i18n"
import { withStates } from "@gd/ui"
import type { AccountEntry, AccountStatus } from "@gd/core_module/bindings"
import {
  For,
  JSX,
  Match,
  Show,
  Switch,
  createEffect,
  createSignal,
  onCleanup,
  onMount
} from "solid-js"
import { useGDNavigate } from "@/managers/NavigationManager"
import { apiUrl, rspc } from "@/utils/rspcClient"
import { logoUrl } from "@/utils/logos"
import { getAccountImageUuid } from "@/utils/showcaseHelpers"
import { useGlobalStore } from "../GlobalStoreContext"
import { needsAttention, stripAccounts } from "./model"
import {
  addAccountPath,
  animatesOpen,
  STRIP_CLOSE_EASE,
  STRIP_CLOSE_MS,
  STRIP_OPEN_EASE,
  STRIP_OPEN_MS,
  watchOpenStrip
} from "./behaviour"
import { createStripPhases } from "./phases"
import { motion } from "@/themes/motion"

const SETTINGS = "/settings/accounts"

const headUrl = (account: AccountEntry) =>
  apiUrl(`/account/headImage?uuid=${getAccountImageUuid(account)}`)

const StatusIcon = (props: { status: AccountStatus }) => (
  <Switch>
    <Match when={props.status === "ok"}>
      <div class="i-hugeicons:tick-02 h-4 w-4 shrink-0 text-green-500" />
    </Match>
    <Match when={props.status === "expired"}>
      <div class="i-hugeicons:alert-01 h-4 w-4 shrink-0 text-yellow-500" />
    </Match>
    <Match when={props.status === "refreshing"}>
      <div class="i-hugeicons:loading-03 h-4 w-4 shrink-0 text-yellow-500" />
    </Match>
    <Match when={props.status === "invalid"}>
      <div class="i-hugeicons:cancel-01 h-4 w-4 shrink-0 text-red-500" />
    </Match>
  </Switch>
)

// No outline utility: the focus ring comes from themes/controls.css. One
// utility per kind per button, since UnoCSS sorts utilities its own way.
const BASE =
  "flex h-7 cursor-pointer items-center rounded-md border-0 px-1.5 transition-colors hover:bg-darkSlate-600 hover:text-lightSlate-50"
const ITEM = `${BASE} shrink-0 gap-2 bg-transparent text-sm text-lightSlate-500`
const SMALL_ITEM = `${BASE} min-w-0 gap-2 bg-transparent text-xs text-lightSlate-500`
// Its fill is in themes/controls.css: the reset clears button backgrounds.
const ACTIVE = `${BASE} min-w-0 gap-2 text-sm text-lightSlate-50`
const FACE = `${BASE} shrink-0 group relative bg-transparent text-sm text-lightSlate-500`

/**
 * The top bar's account button. It opens a strip inside the bar, since the ad
 * column below is a native view no menu can draw over.
 */
export const AccountStrip = (props: {
  searchBox: HTMLDivElement
  /** The 48 px compact top bar. */
  dense?: boolean
  /** So the bar can make room. */
  onOpenChange?: (open: boolean) => void
}) => {
  const globalStore = useGlobalStore()
  const navigator = useGDNavigate()
  const location = useLocation()
  const [t] = useTransContext()
  let root: HTMLDivElement | undefined
  let button: HTMLButtonElement | undefined
  let strip: HTMLDivElement | undefined
  let content: HTMLDivElement | undefined

  const animated = () => animatesOpen(motion())
  // Mounted and shown (phases.ts). `expanded` is set on click, a frame before
  // the strip shows.
  const phases = createStripPhases({
    closeMs: () => (animated() ? STRIP_CLOSE_MS : 0)
  })
  const [expanded, setExpanded] = createSignal(false)
  // No transitions before the first paint, so the closed width does not animate in.
  const [ready, setReady] = createSignal(false)
  onMount(() => requestAnimationFrame(() => setReady(true)))

  // The strip grows from the button's width to its own over the bar, so
  // nothing else in the bar moves.
  const [buttonWidth, setButtonWidth] = createSignal(0)
  const [contentWidth, setContentWidth] = createSignal(0)
  const measure = (el: HTMLElement, set: (width: number) => void) => {
    set(el.offsetWidth)
    const observer = new ResizeObserver(() => set(el.offsetWidth))
    observer.observe(el)
    onCleanup(() => observer.disconnect())
  }
  // Leave room for the search focus ring, even when the ad sits beside the bar.
  const [available, setAvailable] = createSignal(0)
  const maxWidth = () => (available() ? `${available()}px` : undefined)
  createEffect(() => {
    if (!phases.mounted() || !root) return
    const search = props.searchBox
    const trigger = root
    const update = () => {
      const room =
        trigger.getBoundingClientRect().right -
        search.getBoundingClientRect().right
      setAvailable(Math.floor(room) - 8)
    }
    update()
    const observer = new ResizeObserver(update)
    observer.observe(search)
    observer.observe(trigger)
    const nav = trigger.closest("nav")
    if (nav) observer.observe(nav)
    onCleanup(() => observer.disconnect())
  })
  const stripWidth = () => {
    const width = phases.shown() ? contentWidth() : buttonWidth()
    return width > 0 ? `${width}px` : undefined
  }
  /** "none" without motion. */
  const transition = (opening: string, closing: string) =>
    ready() && animated() ? (phases.shown() ? opening : closing) : "none"

  const setActiveAccount = rspc.createMutation(() => ({
    mutationKey: ["account.setActiveUuid"]
  }))

  const model = () =>
    stripAccounts(
      globalStore.accounts.data ?? [],
      globalStore.currentlySelectedAccountUuid.data
    )
  const validGDLUser = () =>
    globalStore.gdlAccount.data?.status === "valid"
      ? globalStore.gdlAccount.data?.value
      : undefined
  const gdlAccountUnavailable = () =>
    globalStore.gdlAccount.isError && !!globalStore.settings.data?.gdlAccountId

  createEffect(() => props.onOpenChange?.(phases.shown()))
  // Unmounted while open (the accounts query reset): give the bar back.
  onCleanup(() => props.onOpenChange?.(false))

  const close = (returnFocus: boolean) => {
    setExpanded(false)
    phases.close()
    if (returnFocus)
      queueMicrotask(() => button?.focus({ preventScroll: true }))
  }
  const go = (path: string) => {
    close(false)
    navigator.navigate(path)
  }
  const switchTo = (uuid: string) => {
    setActiveAccount.mutate(uuid)
    close(true)
  }

  const items = () =>
    content ? [...content.querySelectorAll<HTMLButtonElement>("button")] : []

  // By keyboard, focus the active account; by pointer, the strip itself, so
  // no ring shows.
  const openStrip = (byKeyboard: boolean) => {
    setExpanded(true)
    phases.open()
    queueMicrotask(() => {
      if (!strip) return
      if (!byKeyboard) {
        strip.focus({ preventScroll: true })
        return
      }
      const active = strip.querySelector<HTMLButtonElement>(
        '[data-gdl~="account-menu.account.active"]'
      )
      ;(active ?? items()[0])?.focus({ preventScroll: true })
    })
  }

  const onStripKeyDown: JSX.EventHandler<HTMLDivElement, KeyboardEvent> = (
    e
  ) => {
    const list = items()
    if (list.length === 0) return
    const at = list.indexOf(document.activeElement as HTMLButtonElement)
    let next: number | null = null
    if (e.key === "ArrowRight") next = at < 0 ? 0 : (at + 1) % list.length
    else if (e.key === "ArrowLeft")
      next = at < 0 ? list.length - 1 : (at - 1 + list.length) % list.length
    else if (e.key === "Home") next = 0
    else if (e.key === "End") next = list.length - 1
    if (next === null) return
    e.preventDefault()
    list[next].focus()
  }

  // While open: Esc, focus leaving or a press elsewhere closes it (behaviour.ts).
  createEffect(() => {
    if (!expanded() || !root) return
    onCleanup(watchOpenStrip(root, close))
  })

  return (
    <div ref={root} class="relative flex h-full items-center justify-end">
      <button
        ref={(el) => {
          button = el
          measure(el, setButtonWidth)
        }}
        type="button"
        data-gdl="account-menu.button"
        aria-expanded={expanded()}
        inert={expanded()}
        class="cursor-pointer rounded-lg border-0 bg-transparent p-0 text-inherit"
        style={{
          opacity: phases.shown() ? 0 : 1,
          "pointer-events": expanded() ? "none" : undefined,
          transition: transition(
            "opacity 100ms ease-out",
            "opacity 160ms ease-out 120ms"
          )
        }}
        onClick={(e) => openStrip(e.detail === 0)}
      >
        <div
          data-gdl={withStates("account-menu.trigger", { open: expanded() })}
          class="group relative rounded-lg transition-all duration-100 ease-spring"
          classList={{ "p-4": !props.dense, "px-4 py-2": props.dense }}
        >
          <div
            data-gdl="account-menu.highlight"
            class="bg-darkSlate-700 -z-1 absolute left-0 top-0 h-full w-full scale-75 rounded-md opacity-0 transition-[transform,opacity] duration-150 ease-[cubic-bezier(.4,0,.2,1)] group-hover:scale-100 group-hover:opacity-100"
          />
          <div class="flex items-center gap-4">
            <img
              src={(() => {
                const active = model().active
                return active
                  ? headUrl(active)
                  : apiUrl("/account/headImage?uuid=")
              })()}
              alt=""
              class="h-6 w-6 rounded-md"
            />
            <div class="max-w-30 truncate">{model().active?.username}</div>
            <div class="i-hugeicons:arrow-down-01 h-4 w-4" />
          </div>
        </div>
      </button>
      <Show when={phases.mounted()}>
        {/* The pill grows out of the button's right edge over the buttons
            beside it; its contents sit at its right edge. */}
        <div
          ref={strip}
          data-gdl="account-menu.strip"
          role="toolbar"
          aria-label={t("accounts:_trn_minecraft_accounts")}
          tabIndex={-1}
          inert={!expanded()}
          class="bg-darkSlate-700 absolute right-0 top-1/2 z-10 -translate-y-1/2 overflow-clip rounded-lg outline-none"
          style={{
            width: stripWidth(),
            "max-width": maxWidth(),
            height: `${props.dense ? 36 : 40}px`,
            opacity: phases.shown() ? 1 : 0,
            transition: transition(
              `width ${STRIP_OPEN_MS}ms ${STRIP_OPEN_EASE}, opacity 120ms ease-out`,
              `width ${STRIP_CLOSE_MS}ms ${STRIP_CLOSE_EASE}, opacity 120ms ease-in 140ms`
            )
          }}
          onKeyDown={onStripKeyDown}
        >
          <div
            ref={(el) => {
              content = el
              measure(el, setContentWidth)
            }}
            class="absolute inset-y-0 right-0 flex w-max items-center gap-1 px-1.5"
            classList={{
              "account-strip-tight": available() < 440
            }}
            style={{
              "max-width": maxWidth(),
              // Fades and slides in with the growth, and out as it shrinks.
              opacity: phases.shown() ? 1 : 0,
              transform: phases.shown() ? "none" : "translateX(16px)",
              transition: transition(
                `opacity 200ms ease-out 40ms, transform ${STRIP_OPEN_MS}ms ${STRIP_OPEN_EASE}`,
                `opacity 120ms ease-in, transform ${STRIP_CLOSE_MS}ms ${STRIP_CLOSE_EASE}`
              )
            }}
          >
            <Show when={model().active}>
              {(active) => (
                <button
                  type="button"
                  data-gdl={withStates("account-menu.account", {
                    active: true,
                    attention: !!needsAttention(active().status)
                  })}
                  class={ACTIVE}
                  onClick={() => close(true)}
                >
                  <img
                    src={headUrl(active())}
                    alt=""
                    class="h-6 w-6 shrink-0 rounded-md"
                  />
                  <span
                    data-gdl="account-menu.account.name"
                    class="max-w-30 truncate"
                  >
                    {active().username}
                  </span>
                  <StatusIcon status={active().status} />
                </button>
              )}
            </Show>
            <For each={model().faces}>
              {(account) => {
                const attention = () => needsAttention(account.status)
                return (
                  <button
                    type="button"
                    aria-label={account.username}
                    data-gdl={withStates("account-menu.account", {
                      attention: !!attention()
                    })}
                    class={FACE}
                    onClick={() => switchTo(account.uuid)}
                  >
                    <span class="relative shrink-0">
                      <img
                        src={headUrl(account)}
                        alt=""
                        class="block h-6 w-6 rounded-md"
                      />
                      <Show when={attention()}>
                        <span
                          class="absolute -right-0.5 -top-0.5 h-1.5 w-1.5 rounded-full"
                          classList={{
                            "bg-yellow-500": attention() === "warning",
                            "bg-red-500": attention() === "error"
                          }}
                        />
                      </Show>
                    </span>
                    {/* Out of the layout: a name that pushed the faces aside
                        would move them from under the pointer. */}
                    <span
                      data-gdl="account-menu.account.name"
                      class="bg-darkSlate-600 text-lightSlate-50 pointer-events-none invisible absolute right-full top-0 z-10 mr-1 flex h-7 items-center whitespace-nowrap rounded-md px-2 opacity-0 transition-opacity duration-150 group-hover:visible group-hover:opacity-100 group-focus-visible:visible group-focus-visible:opacity-100 motion-reduce:transition-none"
                    >
                      <span class="max-w-30 truncate">{account.username}</span>
                    </span>
                  </button>
                )
              }}
            </For>
            <Show when={model().more > 0}>
              <button
                type="button"
                data-gdl="account-menu.more"
                class={ITEM}
                onClick={() => go(SETTINGS)}
              >
                +{model().more}
              </button>
            </Show>
            <button
              type="button"
              data-gdl="account-menu.add"
              aria-label={t("accounts:_trn_add_account")}
              class={ITEM}
              onClick={() => go(addAccountPath(location))}
            >
              <div class="i-hugeicons:add-01 h-5 w-5" />
            </button>
            <div class="bg-darkSlate-500 mx-1 h-5 w-px shrink-0" />
            <button
              type="button"
              data-gdl="account-menu.gdl"
              class={SMALL_ITEM}
              onClick={() => go(SETTINGS)}
            >
              <img src={logoUrl} alt="" class="h-5 w-5 shrink-0" />
              <Switch
                fallback={
                  <span class="max-w-30 truncate">
                    {t("accounts:_trn_no_account_synced")}
                  </span>
                }
              >
                <Match when={validGDLUser()}>
                  {(user) => (
                    <span class="max-w-30 truncate">{user().displayName}</span>
                  )}
                </Match>
                <Match when={gdlAccountUnavailable()}>
                  <span class="max-w-30 truncate text-yellow-400">
                    {t("accounts:_trn_gdl_account_unavailable")}
                  </span>
                </Match>
              </Switch>
            </button>
            <button
              type="button"
              data-gdl="account-menu.manage"
              aria-label={t("accounts:_trn_manage_accounts")}
              class={ITEM}
              onClick={() => go(SETTINGS)}
            >
              <div class="i-hugeicons:settings-01 h-5 w-5" />
            </button>
            <button
              type="button"
              data-gdl="account-menu.close"
              aria-label={t("general:_trn_close")}
              class={ITEM}
              onClick={() => close(true)}
            >
              <div class="i-hugeicons:arrow-up-01 h-4 w-4" />
            </button>
          </div>
        </div>
      </Show>
    </div>
  )
}

export default AccountStrip
