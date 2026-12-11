import { useLocation } from "@solidjs/router"
import { Show, createSignal, onMount } from "solid-js"
import { wideLogoUrl } from "@/utils/logos"
import { Tabs, TabsList, TabsTrigger, TabsIndicator } from "@gd/ui"
import { useGDNavigate } from "@/managers/NavigationManager"
import AddonFailures from "./AddonFailures"
import Notifications from "./Notifications"
import TaskWarnings from "./TaskWarnings"
import GameCrashes from "./GameCrashes"
import HookRuns from "./HookRuns"
import RestoredServers from "./RestoredServers"
import { AccountStrip } from "./AccountStrip"
import { animatesOpen } from "./AccountStrip/behaviour"
import { motion } from "@/themes/motion"

import { useGlobalStore } from "./GlobalStoreContext"
import { EnhancedSearchBar } from "./EnhancedSearchBar"
import { hasPendingUpdate, showPendingUpdateToast } from "@/utils/updater"
import { useTransContext } from "@gd/i18n"
import { DecorationSlot } from "@/themes/DecorationSlot"
import { NAV_BAND_CLIP } from "@/themes/decorations"
import { layout, NAV_METRICS } from "@/themes/layout"
import { useNavState } from "./navState"

// The top bar of the standard and compact layouts; the rail is NavRail.
const AppNavbar = () => {
  const location = useLocation()
  const navigator = useGDNavigate()
  const globalStore = useGlobalStore()

  const [t] = useTransContext()

  const { isLogin, selectedValue } = useNavState()
  const metrics = () =>
    layout().nav === "compact" ? NAV_METRICS.compact : NAV_METRICS.standard
  // The open account strip lies over the update, notifications, Settings and News
  // buttons, which fade out under it and keep their place, so the search box
  // and the rest of the bar never move.
  const [stripOpen, setStripOpen] = createSignal(false)
  // No transitions until the first paint, so the bar doesn't animate in.
  const [ready, setReady] = createSignal(false)
  onMount(() => requestAnimationFrame(() => setReady(true)))
  const fadeTransition = () =>
    !ready() || !animatesOpen(motion())
      ? "none"
      : stripOpen()
        ? "opacity 100ms ease-out"
        : "opacity 160ms ease-out 120ms"

  return (
    <Show when={!isLogin() && layout().nav !== "rail"}>
      <nav
        data-gdl="nav"
        class="disable-view-transition relative bg-darkSlate-800 text-lightSlate-50 flex items-center justify-between gap-8 px-5"
        style={{
          height: `${metrics().height}px`,
          // Popovers and tooltips portal out of the nav, so clipping is safe.
          ...NAV_BAND_CLIP
        }}
      >
        <div
          data-gdl="nav.home"
          class="group relative z-0 flex h-full w-fit items-center"
          onClick={() => navigator.navigate("/library")}
        >
          <div
            data-gdl="nav.home.highlight"
            class="bg-darkSlate-700 -z-1 absolute left-0 top-0 h-full w-full scale-75 rounded-md opacity-0 transition-[transform,opacity] duration-150 ease-[cubic-bezier(.4,0,.2,1)] group-hover:scale-100 group-hover:opacity-100"
            style={{
              "will-change": "transform, opacity"
            }}
          />
          <div class="flex items-center gap-2 px-2">
            <div
              data-gdl="nav.back"
              class="i-hugeicons:arrow-left-01 h-6 w-6 transition-[transform,opacity] duration-200 ease-[cubic-bezier(.4,0,.2,1)]"
              classList={{
                "opacity-0 -translate-x-4": location.pathname === "/library"
              }}
              style={{
                "will-change": "transform, opacity"
              }}
            />
            <div
              data-gdl="nav.logo"
              class="relative isolate flex transition-transform duration-200 ease-[cubic-bezier(.4,0,.2,1)]"
              classList={{
                "-translate-x-4": location.pathname === "/library"
              }}
              style={{
                "will-change": "transform"
              }}
            >
              <img
                data-testid="navbar-logo"
                src={wideLogoUrl}
                class="max-w-none"
                style={{ height: `${metrics().logo}px` }}
              />
              <DecorationSlot anchor="nav.logo" />
            </div>
          </div>
        </div>
        <div
          data-gdl="nav.search"
          class="flex w-full min-w-0 items-center justify-center gap-4"
        >
          <EnhancedSearchBar size={metrics().search} />
        </div>
        <div
          data-gdl="nav.actions"
          class="text-lightSlate-50 flex h-full shrink-0 list-none items-center"
        >
          <div
            class="flex h-full items-center justify-end"
            inert={stripOpen()}
            style={{
              opacity: stripOpen() ? 0 : 1,
              transition: fadeTransition()
            }}
          >
            <div class="flex w-max shrink-0 items-center gap-6 pr-6">
              <AddonFailures />
              <TaskWarnings />
              <GameCrashes />
              <HookRuns />
              <RestoredServers />
              <Show when={hasPendingUpdate()}>
                <div
                  data-gdl="nav.update"
                  class="animate-icons-on-hover cursor-pointer text-green-500 hover:text-green-400 transition-colors"
                  onClick={showPendingUpdateToast}
                  title={t("app:_trn_update_pending_tooltip")}
                >
                  <div class="i-hugeicons:download-04 text-2xl" />
                </div>
              </Show>
              <Notifications />
              <Tabs
                value={selectedValue()}
                class="h-auto w-auto flex-row items-center"
              >
                <TabsList class="bg-transparent gap-4 h-auto">
                  <Show when={selectedValue()}>
                    <TabsIndicator />
                  </Show>
                  <TabsTrigger
                    value="settings"
                    class="p-2"
                    data-testid="navbar-settings"
                    data-gdl="nav.settings"
                    onClick={() => navigator.navigate("/settings")}
                  >
                    <div
                      data-gdl="tab.icon"
                      class="i-hugeicons:settings-01 h-6 w-6"
                    />
                  </TabsTrigger>
                  <TabsTrigger
                    value="news"
                    class="p-2"
                    data-gdl="nav.news"
                    onClick={() => navigator.navigate("/news")}
                  >
                    <div data-gdl="tab.icon" class="i-hugeicons:news h-6 w-6" />
                  </TabsTrigger>
                </TabsList>
              </Tabs>
            </div>
          </div>
          <div
            data-gdl="account-menu"
            class="mr-6 flex h-full items-center justify-end lg:min-w-fit"
          >
            <Show when={globalStore.accounts.data}>
              <AccountStrip
                dense={layout().nav === "compact"}
                onOpenChange={setStripOpen}
              />
            </Show>
          </div>
        </div>
        {/* The nav is not isolated, so the slot's z-index would leak into the root
            stacking context and paint over the content column's effects. */}
        <DecorationSlot anchor="nav" class="!z-0" />
      </nav>
    </Show>
  )
}

export default AppNavbar
