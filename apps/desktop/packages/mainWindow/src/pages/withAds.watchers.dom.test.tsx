import { expect, it, vi } from "vitest"
import { createContext } from "solid-js"
import { render } from "solid-js/web"

const c = vi.hoisted(() => ({ nav: "standard" as "standard" | "rail" }))
for (const name of [
  "AddonFailures",
  "TaskWarnings",
  "GameCrashes",
  "HookRuns",
  "RestoredServers"
]) {
  vi.doMock(`@/components/${name}`, () => ({
    default: () => <i data-watcher={name} />
  }))
}
vi.mock("@/themes/layout", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/themes/layout")>()),
  layout: () => ({ nav: c.nav })
}))
vi.mock("@/components/AdBanner", () => ({ AdsBanner: () => <div /> }))
vi.mock("@/components/TopBannerAd", () => ({ TopBannerAd: () => <div /> }))
vi.mock("@/components/Navbar", () => ({ default: () => <nav /> }))
vi.mock("@/components/NavRail", () => ({ default: () => <nav /> }))
vi.mock("@/components/EnhancedSearchBar", () => ({
  EnhancedSearchBar: () => <div />
}))
vi.mock("@solidjs/router", () => ({
  useLocation: () => ({ pathname: "/library" })
}))
vi.mock("@/managers/NavigationManager", () => ({ PAGE_ID: "page" }))
vi.mock("@/themes/DecorationSlot", () => ({ DecorationSlot: () => null }))
vi.mock("@/themes/effects/EffectsLayer", () => ({ EffectsLayer: () => null }))
vi.mock("@/components/ThemedPatternSVG", () => ({ default: () => <svg /> }))
vi.mock("@/managers/ModalsManager", () => ({ useModal: () => undefined }))
vi.mock("@/components/SearchInputContext", () => ({
  SearchInputContext: createContext()
}))
vi.mock("@/utils/platformSearch", () => ({ getSearchResults: () => ({}) }))
vi.mock("@/utils/rspcClient", () => ({
  rspc: { createQuery: () => ({ data: undefined }) }
}))
vi.mock("@/utils/formatBytes", () => ({ formatBytes: () => "" }))
vi.mock("@gd/i18n", () => ({
  Trans: (props: any) => <span>{props.key}</span>,
  useTransContext: () => [(key: string) => key]
}))
vi.mock("@gd/ui", () => ({
  Button: (props: any) => <button>{props.children}</button>
}))

// adhelper asks main for the ad size as soon as it is loaded.
Object.assign(window, {
  getAdSize: () =>
    Promise.resolve({ adSize: { width: 400, height: 600, shouldShow: true } }),
  adSizeChanged: () => {},
  // The ad itself is main's own view; the page only labels it.
  adView: { setLabels: () => {}, onOpenWhyAds: () => () => {} }
})

const { default: withAdsLayout } = await import("./withAds")

const WATCHERS = [
  "AddonFailures",
  "TaskWarnings",
  "GameCrashes",
  "HookRuns",
  "RestoredServers"
]

// The watchers draw nothing and only raise notices, so they run in the frame
// every nav shares; the top bar is not there under a rail.
for (const nav of ["standard", "rail"] as const) {
  it(`runs each notice watcher once with the ${nav} nav`, () => {
    c.nav = nav
    const root = document.createElement("div")
    document.body.append(root)
    const dispose = render(
      () => withAdsLayout({ children: <div>page</div> }),
      root
    )
    try {
      for (const name of WATCHERS) {
        expect(
          root.querySelectorAll(`[data-watcher="${name}"]`),
          name
        ).toHaveLength(1)
      }
    } finally {
      dispose()
      root.remove()
    }
  })
}
