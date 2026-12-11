import AppNavbar from "@/components/Navbar"
import NavRail from "@/components/NavRail"
import { EnhancedSearchBar } from "@/components/EnhancedSearchBar"
import { useLocation } from "@solidjs/router"
import { createEffect, JSX, onCleanup, onMount, Show } from "solid-js"

import adSize, { bannerAdSize, setAdLayoutMounted } from "@/utils/adhelper"
import { useTransContext } from "@gd/i18n"
import { useModal } from "@/managers/ModalsManager"
import { PAGE_ID } from "@/managers/NavigationManager"
import { SearchInputContext } from "@/components/SearchInputContext"
import { getSearchResults } from "@/utils/platformSearch"
import { activeTheme } from "@/themes/active"
import { DecorationSlot } from "@/themes/DecorationSlot"
import { CONTENT_COLUMN_CLIP, NAV_BAND_CLIP } from "@/themes/decorations"
import { EffectsLayer } from "@/themes/effects/EffectsLayer"
import {
  adColumnSpacer,
  layout,
  railWidth,
  showsSearchStrip
} from "@/themes/layout"
import ThemedPatternSVG from "@/components/ThemedPatternSVG"
import AddonFailures from "@/components/AddonFailures"
import TaskWarnings from "@/components/TaskWarnings"
import GameCrashes from "@/components/GameCrashes"
import HookRuns from "@/components/HookRuns"
import RestoredServers from "@/components/RestoredServers"

function withAdsLayout(props: { children?: JSX.Element }) {
  const modalContext = useModal()
  const [t] = useTransContext()
  const location = useLocation()
  onMount(() => setAdLayoutMounted(true))
  onCleanup(() => setAdLayoutMounted(false))

  // The theme's nav: a top bar (standard, compact) or a rail at the left.
  // Main's ad view never moves; every layout reserves its column at full
  // height and only lines the column's art up with it.
  const nav = () => layout().nav
  const rail = () => nav() === "rail"
  // On a display too short for the ad under the top bar, the ad column runs
  // beside it, the whole height of the window: the bar and the banner end
  // where the column starts, and main puts the ad view at the window's top.
  const beside = () => !!adSize.besideNavbar
  const besideTopBar = () =>
    beside() && !rail() ? `calc(100vw - ${adSize.width}px)` : undefined
  const spacer = () => (beside() ? 0 : adColumnSpacer(nav()))

  // The ad itself lives in a separate view owned by the main process; the page
  // only provides its label and handles its click.
  createEffect(() => {
    window.adView.setLabels(t("ads:_trn_why_are_ads_needed"))
  })

  // Lets popovers/themes keep out of the column the main process positions the
  // ad view in. Only while this layout (and so the column) is on screen.
  createEffect(() => {
    document.documentElement.style.setProperty(
      "--ad-column-width",
      adSize.shouldShow ? `${adSize.width}px` : "0px"
    )
  })
  onCleanup(() => {
    document.documentElement.style.setProperty("--ad-column-width", "0px")
  })
  // Lets fixed-position bars start right of the rail.
  createEffect(() => {
    document.documentElement.style.setProperty(
      "--gdl-rail-width",
      `${railWidth(nav())}px`
    )
  })
  onCleanup(() => {
    document.documentElement.style.setProperty("--gdl-rail-width", "0px")
  })

  onMount(() => {
    const unsubscribe = window.adView.onOpenWhyAds(() => {
      modalContext?.openModal({ name: "whyAreAdsNeeded" })
    })
    onCleanup(unsubscribe)
  })
  const searchResults = getSearchResults({
    limit: 20,
    offset: 0
  })

  return (
    <SearchInputContext.Provider value={searchResults}>
      {/* They draw nothing and only raise notices, so they run under every
          nav: the top bar is not there under a rail. */}
      <AddonFailures />
      <TaskWarnings />
      <GameCrashes />
      <HookRuns />
      <RestoredServers />
      <div class="flex h-screen" classList={{ "flex-col": !rail() }}>
        <div
          class="shrink-0"
          data-testid="ads-layout-top"
          style={{ width: besideTopBar() }}
        >
          <AppNavbar />
        </div>
        <Show when={rail()}>
          <NavRail />
        </Show>
        <div class="flex min-h-0 min-w-0 flex-1 flex-col">
          <div
            class="flex min-h-0 flex-1"
            classList={{ "w-screen": !rail(), "w-full": rail() }}
          >
            <main class="relative grow">
              <div class="flex h-full justify-end">
                {/* The search strip, when there is one, sits above the content
                  column, so the column's effects and decorations start under
                  it, as they start under a top bar. */}
                <div
                  class="flex h-full flex-col"
                  style={{
                    width: `calc(100vw - ${railWidth(nav())}px - ${adSize.width}px)`
                  }}
                >
                  <Show when={showsSearchStrip(nav(), location.pathname)}>
                    <div
                      data-gdl="nav nav.search"
                      class="bg-darkSlate-800 flex h-[60px] shrink-0 items-center px-5"
                      style={NAV_BAND_CLIP}
                    >
                      <EnhancedSearchBar />
                    </div>
                  </Show>
                  <div
                    data-gdl="content"
                    class="relative isolate min-h-0 flex-1"
                    style={CONTENT_COLUMN_CLIP}
                  >
                    <div id={PAGE_ID} class="relative z-0 h-full">
                      {props.children}
                    </div>
                    <DecorationSlot anchor="content" />
                    <EffectsLayer />
                  </div>
                </div>
                <Show when={adSize.shouldShow}>
                  {/* Keeps the column's place in the row while the column
                      itself is taken out of it below. */}
                  <Show when={beside()}>
                    <div
                      class="shrink-0"
                      style={{ width: `${adSize.width}px` }}
                    />
                  </Show>
                  <div
                    class="flex flex-col gap-2 items-center"
                    classList={{
                      "relative h-full": !beside(),
                      "fixed right-0 top-0 h-screen": beside(),
                      // The backdrop colour is the column's own, so a theme's
                      // ad-column-background rule replaces it; the logo
                      // pattern draws on top in its own layer.
                      "bg-darkSlate-900": !activeTheme()?.background
                    }}
                    data-gdl="ad-column-background"
                    data-testid="ads-column"
                    style={{
                      width: `${adSize.width}px`,
                      "view-transition-name": `ad`,
                      // Lines the placeholders up with the ad view, which stays
                      // at main's top under every nav. Padding, not a child: the
                      // column's gap would add to a spacer element.
                      "padding-top": spacer() ? `${spacer()}px` : undefined
                    }}
                  >
                    <Show when={!activeTheme()?.background}>
                      <div
                        data-gdl="ad-column-background.pattern"
                        class="text-darkSlate-800 absolute inset-0 overflow-hidden pointer-events-none"
                      >
                        <ThemedPatternSVG />
                      </div>
                    </Show>
                    <Show when={bannerAdSize.shouldShow}>
                      <div
                        class="relative z-10"
                        data-testid="ad-slot"
                        style={{
                          width: `${bannerAdSize.width}px`,
                          height: `${bannerAdSize.height}px`
                        }}
                      />
                    </Show>
                    <div
                      class="relative z-10"
                      data-testid="ad-slot"
                      style={{
                        width: `${adSize.width}px`,
                        height: `${adSize.height}px`
                      }}
                    />
                  </div>
                </Show>
              </div>
            </main>
          </div>
        </div>
      </div>
    </SearchInputContext.Provider>
  )
}

export default withAdsLayout
