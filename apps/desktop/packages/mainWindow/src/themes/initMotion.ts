import { createComputed, createSignal, onCleanup } from "solid-js"
import { useGlobalStore } from "@/components/GlobalStoreContext"
import { rspc } from "@/utils/rspcClient"
import { isSoftwareRenderer, probeRenderer } from "./gpu"
import {
  isGameRunning,
  motionState,
  setMotion,
  setThemeMotion,
  themeMotionState
} from "./motion"

// Wiring only (imports JSX modules, so unit tests never load it): feeds the
// pure motionState from the app setting, the OS preference, the window's
// visibility and running games. html[data-gdl-motion] carries the theme's
// state, which also holds still while Theme effects is off and is off
// without GPU acceleration.
const initMotion = () => {
  const store = useGlobalStore()
  const preferences = rspc.createQuery(() => ({
    queryKey: ["themes.getPreferences"]
  }))

  const query = window.matchMedia("(prefers-reduced-motion: reduce)")
  // Every input is read before the first state is set, so the first value is
  // never a blind "run".
  const [os, setOs] = createSignal(query.matches)
  const [domVisible, setDomVisible] = createSignal(
    document.visibilityState === "visible"
  )
  const [mainVisible, setMainVisible] = createSignal(true)
  // Assumed to have a GPU until the probe answers, so nothing waits on it.
  const [software, setSoftware] = createSignal(false)
  void window.themeHost
    .checksGpu()
    .then((check) => (check ? probeRenderer() : undefined))
    .catch(() => undefined)
    .then((renderer) => {
      if (renderer === undefined || !isSoftwareRenderer(renderer)) return
      console.info(
        `Theme motion is off: no GPU acceleration (WebGL renderer: ${renderer ?? "none"})`
      )
      setSoftware(true)
    })

  const onOs = (e: MediaQueryListEvent) => setOs(e.matches)
  const onVisibility = () =>
    setDomVisible(document.visibilityState === "visible")
  query.addEventListener("change", onOs)
  document.addEventListener("visibilitychange", onVisibility)
  const stopMain = window.themeHost.onWindowVisibility(setMainVisible)

  onCleanup(() => {
    query.removeEventListener("change", onOs)
    document.removeEventListener("visibilitychange", onVisibility)
    stopMain()
  })

  // createComputed runs now, not after the first render. Until the settings
  // are loaded the app setting is unknown, so treat it as reduced (the calm
  // choice) rather than start animating.
  createComputed(() => {
    const settings = store.settings.data
    const state = motionState({
      reducedMotion: settings ? settings.reducedMotion : true,
      osReducedMotion: os(),
      visible: domVisible() && mainVisible(),
      gameRunning: isGameRunning(store.instances.data)
    })
    setMotion(state)
    const themeState = themeMotionState(
      state,
      preferences.data?.effects,
      software()
    )
    setThemeMotion(themeState)
    document.documentElement.dataset.gdlMotion = themeState
  })
}

export default initMotion
