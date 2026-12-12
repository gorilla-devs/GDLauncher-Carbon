import {
  createEffect,
  createSignal,
  JSX,
  onCleanup,
  onMount,
  untrack
} from "solid-js"
import { useLocation } from "@solidjs/router"
import initThemes from "./utils/theme"
import initMotion from "./themes/initMotion"
import initSeason from "./themes/initSeason"
import initThemeDrop from "./themes/initThemeDrop"
import initSounds from "./themes/initSounds"
import {
  betaPromptChecked,
  setBetaPromptChecked
} from "./utils/betaPromptLatch"
import { rspc } from "@/utils/rspcClient"
import { useModal } from "./managers/ModalsManager"
import { useGDNavigate } from "./managers/NavigationManager"
import { acceptProtocolUrl } from "./utils/protocolAction"
import { checkForUpdates } from "./utils/updater"
import JavaAdvisoryNotifier from "./components/JavaAdvisoryNotifier"
import JavaIssueNotifier from "./components/JavaIssueNotifier"
import { windowCloseWarningAcquireLock } from "./managers/ModalsManager/modals/WindowCloseWarning"
import { ACCOUNT_BANNED_EVENT } from "./utils/bannedEventBridge"
import {
  showRuntimeMoveNotice,
  showUnavailableRuntimePath
} from "./utils/runtimeMoveNotice"
import ShutdownPrompt from "./components/ShutdownPrompt"
import CoreStopped from "./components/CoreStopped"

interface Props {
  createInvalidateQuery: () => () => void
  children?: JSX.Element
}

const App = (props: Props) => {
  const [runItOnce, setRunItOnce] = createSignal(true)
  const modalsContext = useModal()
  const navigate = useGDNavigate()
  const currentRoute = useLocation()

  onCleanup(props.createInvalidateQuery())

  // While subscribed, main holds a close during a game for this warning.
  const stopCloseWarning = window.onShowWindowCloseModal((reasons) => {
    if (windowCloseWarningAcquireLock) {
      modalsContext?.openModal(
        {
          name: "windowCloseWarning"
        },
        { action: "quit", ...reasons }
      )
    }
  })
  onCleanup(() => stopCloseWarning?.())

  initThemes()
  initMotion()
  initSeason()
  initThemeDrop()
  initSounds()

  checkForUpdates()

  // Listen for account banned events from rspcClient
  onMount(() => {
    const handleBanned = () => {
      modalsContext?.openModal({ name: "accountBanned" })
    }
    window.addEventListener(ACCOUNT_BANNED_EVENT, handleBanned)
    onCleanup(() =>
      window.removeEventListener(ACCOUNT_BANNED_EVENT, handleBanned)
    )
  })

  // Handle protocol URLs (gdlauncher://, curseforge://, modrinth://).
  // Must live inside ModalProvider so gdlauncher://share/* can open the
  // sharePreview modal — NavigationManager is above the modal provider and
  // useModal() returns undefined there.
  onMount(() => {
    const unsubscribe = window.onProtocolUrl?.((url) =>
      acceptProtocolUrl(url, {
        share: (shareCode) => {
          modalsContext?.openModal({ name: "sharePreview" }, { shareCode })
        },
        navigate: (route) => navigate.navigate(route)
      })
    )
    onCleanup(() => unsubscribe?.())
  })

  // After a data folder move, every start names what stayed in the old folder
  // until acknowledged.
  onMount(() => {
    void showRuntimeMoveNotice((notice) =>
      modalsContext?.openModal({ name: "runtimeMoveNotice" }, notice)
    )
  })

  // A start that could not open the data folder (drive not connected) uses the
  // default and says so.
  onMount(() => {
    void showUnavailableRuntimePath((value) =>
      modalsContext?.openModal({ name: "runtimePathUnavailable" }, value)
    )
  })

  // First launch detection using semantic query
  const isFirstLaunch = rspc.createQuery(() => ({
    queryKey: ["settings.isFirstLaunch"]
  }))

  const completeFirstLaunch = rspc.createMutation(() => ({
    mutationKey: ["settings.completeFirstLaunch"]
  }))

  createEffect(() => {
    if (
      isFirstLaunch.data === true &&
      currentRoute.pathname !== "/" &&
      runItOnce()
    ) {
      untrack(() => {
        modalsContext?.openModal({ name: "onBoarding" })
        completeFirstLaunch.mutate(undefined)
      })
      setRunItOnce(false)
    }
  })

  // Beta prompt for stable channel users
  const shouldShowBetaPrompt = rspc.createQuery(() => ({
    queryKey: ["settings.shouldShowBetaPrompt"]
  }))

  createEffect(() => {
    // Only show if not first run, not already checked, and API says we should
    // Note: shouldShowBetaPrompt already checks first launch status internally
    if (!betaPromptChecked() && shouldShowBetaPrompt.data === true) {
      setBetaPromptChecked(true)
      untrack(() => {
        modalsContext?.openModal({ name: "betaPrompt" })
      })
    }
  })

  return (
    <div class="relative w-screen" data-gdl="app">
      <JavaAdvisoryNotifier />
      <JavaIssueNotifier />

      <div class="z-10 flex h-auto w-screen">
        <main class="max-w-screen relative grow">{props.children}</main>
      </div>
      {/* While mounted, main asks here instead of in a native dialog. */}
      <ShutdownPrompt />
      {/* The background service stopped by itself: only a restart helps. */}
      <CoreStopped />
    </div>
  )
}

export default App
