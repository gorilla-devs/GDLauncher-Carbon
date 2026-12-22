import { batch, createSignal } from "solid-js"
import { createStore } from "solid-js/store"

export interface BoundsSize {
  width: number
  height: number
  shouldShow: boolean
  /** The display is too short for the ad under the navbar, so the ad column
   *  runs beside the navbar, the whole height of the window. */
  besideNavbar?: boolean
}

export const [adSize, _setAdSize] = createStore<BoundsSize>({
  width: 0,
  height: 0,
  shouldShow: true
})

export const [bannerAdSize, _setBannerAdSize] = createStore<BoundsSize>({
  width: 0,
  height: 0,
  shouldShow: false
})

// Signal for hiding the "Why are ads needed" text on constrained displays
export const [hideAdText, _setHideAdText] = createSignal(false)

/** Whether a page laid out with the ad column (withAdsLayout) is on screen. The login page has none. */
export const [adLayoutMounted, setAdLayoutMounted] = createSignal(false)

function applyLayout(bounds: Awaited<ReturnType<typeof window.getAdSize>>) {
  batch(() => {
    _setAdSize(bounds.adSize)
    _setBannerAdSize(
      bounds.bannerAdSize ?? { width: 0, height: 0, shouldShow: false }
    )
    _setHideAdText(!!bounds.hideAdText)
  })
}

const init = async () => {
  let updated = false
  window.adSizeChanged((_, bounds) => {
    updated = true
    applyLayout(bounds)
  })
  const bounds = await window.getAdSize()
  if (!updated) applyLayout(bounds)
}

init()

export default adSize
