import {
  addonDownloadingToServer,
  addonInstallCompletion,
  addonInstallFailure
} from "./addonInstallScope"
import { rspc } from "@/utils/rspcClient"
import {
  Switch,
  Match,
  Show,
  createSignal,
  createEffect,
  createMemo,
  batch,
  on,
  onCleanup,
  untrack
} from "solid-js"
import {
  FEUnifiedSearchResult,
  Mod,
  Progress,
  ServerAddon
} from "@gd/core_module/bindings"
import { useModInstallation } from "./hooks/useModInstallation"
import { useInstanceSearch } from "./hooks/useInstanceSearch"
import { useTaskProgress } from "./hooks/useTaskProgress"
import { resolveTaskPoll } from "./hooks/resolveTaskPoll"
import { tellAttemptFailure } from "../AddonFailures/notice"
import { InstanceDropdown } from "./components/InstanceDropdown"
import { InstallButton } from "./components/InstallButton"
import { InstallPlacesStep } from "./components/InstallPlacesStep"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
  toast
} from "@gd/ui"
import { useTransContext } from "@gd/i18n"
import { worldVersionCopy } from "./worldVersionCopy"
import { findInstalledAddon, isInstalledArtifact } from "@/utils/installedAddon"
import { useGlobalStore } from "@/components/GlobalStoreContext"
import useSearchContext from "@/components/SearchInputContext"
import { LOCAL_ERROR_TOAST } from "@/utils/mutationErrorToast"
import { refreshWorldsAfter } from "@/utils/refusalText"
import { worldLabel } from "@/utils/worldLabel"
import {
  asksWhichWorld,
  canBeDatapack,
  installedInInstance,
  isDatapackBuild,
  readInstallPlaces,
  ReadableWorld,
  readableWorld,
  worldDatapackInstall,
  worldTargetName,
  WORLDS_STALE_TIME
} from "@/utils/worldTarget"
import {
  effectiveFileId,
  instanceLinkTarget,
  LinkedFile,
  LinkTarget,
  serverLinkTarget
} from "@/utils/linkedFile"

interface ModDownloadButtonProps {
  fileId?: number | string
  /**
   * The file an install link pinned. An instance or server keeps the pin only
   * where the file fits; otherwise it installs the version resolved for it.
   * Unset for Versions-tab picks, which always install as chosen.
   */
  linkedFile?: LinkedFile
  addon: FEUnifiedSearchResult | undefined
  onDropdownOpenChange?: (isOpen: boolean) => void
  selectedInstanceId?: number
  selectedInstanceMods?: Mod[]
  selectedServerAddons?: ServerAddon[]
  instanceLocked?: boolean
  selectedServerId?: number
  /** World folder a data pack build installs into instead of the instance. */
  selectedWorld?: string
  /** A Versions-tab pick: installs into the instance at once, never asks a world. */
  pickedVersion?: boolean
  /**
   * Whether the Modrinth version `fileId` is a data pack build (a zip tagged
   * "datapack"). Unset: read from the version when the project ships both.
   */
  fileIsDatapackBuild?: boolean
  size?: "small" | "medium" | "large"
  iconOnly?: boolean
  /**
   * Test id for the install button. Set only on the addon page's header
   * button: lists render many buttons, where one id would match them all.
   */
  testId?: string
}

const ModDownloadButton = (props: ModDownloadButtonProps) => {
  const [t] = useTransContext()
  const [acceptedTask, setAcceptedTask] = createSignal<{
    taskId: number
    title: string
    /** A data pack placed in the instance, to be added to a world there. */
    staged: boolean
    server: boolean
    copy: ReturnType<typeof worldVersionCopy>
    world?: string
    instanceId?: number
  }>()
  const [pendingRequest, setPendingRequest] = createSignal(false)
  const [progress, setProgress] = createSignal<number | null>(null)
  const loading = () => pendingRequest() || acceptedTask() !== undefined
  let active = true
  let requestOwner: symbol | undefined
  // The latest server install requested. Clicking it again while it runs is
  // ignored: the core would only install the same addon again afterwards.
  let serverRequest: string | undefined
  onCleanup(() => {
    active = false
    requestOwner = undefined
  })

  const globalStore = useGlobalStore()
  const searchContext = useSearchContext()
  const ctx = rspc.useContext()
  const instanceTarget = (instanceId: number | undefined) =>
    instanceLinkTarget(globalStore?.instances?.data, instanceId)
  // Only link rows need the server's release and loader (cached by the page).
  const serverDetails = rspc.createQuery(() => ({
    queryKey: ["server.getServerDetails", props.selectedServerId ?? 0],
    enabled: !!props.selectedServerId && !!props.linkedFile
  }))
  const serverTarget = () =>
    props.selectedServerId ? serverLinkTarget(serverDetails.data) : undefined

  const worldName = () =>
    props.selectedServerId
      ? undefined
      : worldTargetName(
          props.selectedInstanceId,
          props.addon,
          props.selectedWorld,
          searchContext?.searchQuery().projectType
        )
  // The link's file only where it fits the selected target.
  const instanceFileId = createMemo(() =>
    effectiveFileId(
      props.fileId,
      props.linkedFile,
      props.addon?.type,
      instanceTarget(props.selectedInstanceId)
    )
  )
  const serverFileId = createMemo(() =>
    effectiveFileId(
      props.fileId,
      props.linkedFile,
      props.addon?.type,
      serverTarget()
    )
  )
  const scopedFileId = () =>
    props.selectedServerId ? serverFileId() : instanceFileId()
  // A Modrinth project with a data pack ships both mod jars and data pack
  // builds. A link only names the version, so read it.
  const readsVersion = () =>
    props.fileIsDatapackBuild === undefined &&
    props.fileId !== undefined &&
    props.fileId !== "" &&
    props.addon?.platform === "modrinth" &&
    props.addon.type !== "datapack" &&
    canBeDatapack(props.addon)
  const linkedVersion = rspc.createQuery(() => ({
    queryKey: ["modplatforms.modrinth.getVersion", String(props.fileId ?? "")],
    enabled: readsVersion(),
    // Unread, the version replaces nothing, so no toast.
    meta: LOCAL_ERROR_TOAST
  }))
  // Until the link's version is read it is unknown which installed copy it
  // replaces, so a click would add a second copy. Worlds and servers do not wait.
  const versionUnread = () =>
    readsVersion() &&
    !props.selectedServerId &&
    worldName() === undefined &&
    linkedVersion.data === undefined &&
    !linkedVersion.isError
  const fileIsDatapackBuild = () =>
    props.fileIsDatapackBuild ??
    (readsVersion() && linkedVersion.data
      ? isDatapackBuild(linkedVersion.data)
      : undefined)

  // A data pack for an instance with no world chosen asks where; a mod jar does not.
  const asksWhere = () =>
    !props.selectedServerId &&
    !!props.selectedInstanceId &&
    !props.pickedVersion &&
    worldName() === undefined &&
    !(instanceFileId() !== undefined && fileIsDatapackBuild() === false) &&
    asksWhichWorld(props.addon, searchContext?.searchQuery().projectType)
  // Its identity lets the core refuse an install into a world that changed.
  // On failure the instance is still offered, so no toast.
  const worlds = rspc.createQuery(() => ({
    queryKey: ["instance.getWorlds", props.selectedInstanceId ?? 0],
    enabled: worldName() !== undefined || asksWhere(),
    ...(worldName() === undefined && {
      staleTime: WORLDS_STALE_TIME,
      meta: LOCAL_ERROR_TOAST
    })
  }))
  const targetWorld = createMemo(() => {
    const name = worldName()
    return name === undefined
      ? undefined
      : (worlds.data ?? []).find((world) => world.name === name)
  })
  const worldUnavailable = () =>
    worldName() !== undefined && !readableWorld(targetWorld())

  const {
    instanceLoadingStates,
    instanceTasks,
    installLatestModMutation,
    installModMutation,
    installWorldDatapackMutation,
    handleInstanceSelection,
    handleWorldSelection,
    handleServerInstall,
    clearInstanceLoadingState,
    captureInstallAttempt,
    resolveInstallAttempt,
    instanceInstallFor,
    maybeOpenShaderWizard
  } = useModInstallation(props, {
    instanceTarget,
    serverTarget,
    fileIsDatapackBuild
  })

  // The link file's game versions for a target that gets another version
  // instead; undefined where the pin is kept.
  const mismatchFor = (target: LinkTarget | undefined) =>
    props.linkedFile &&
    props.fileId !== undefined &&
    effectiveFileId(
      props.fileId,
      props.linkedFile,
      props.addon?.type,
      target
    ) === undefined
      ? props.linkedFile.gameVersions
      : undefined
  const linkedFileMismatch = (instanceId: number | undefined) =>
    mismatchFor(instanceTarget(instanceId))

  const {
    searchQuery,
    setSearchQuery,
    hoveredInstanceId,
    setHoveredInstanceId,
    filteredInstances,
    shouldVirtualize
  } = useInstanceSearch({ addon: () => props.addon })

  useTaskProgress(instanceTasks, clearInstanceLoadingState)

  // Reset with the accepted task, before its query can report an outcome.
  // Only Succeeded means it completed.
  const [lastProgress, setLastProgress] = createSignal<Progress | null>(null)

  // Handle task progress for single instance button
  const task = rspc.createQuery(() => ({
    queryKey: ["vtask.getTaskOutcome", acceptedTask()?.taskId ?? null],
    enabled: acceptedTask() !== undefined
  }))

  createEffect(() => {
    const accepted = acceptedTask()
    if (!accepted) return

    const { action, nextLastProgress } = resolveTaskPoll(
      task?.data,
      lastProgress(),
      true
    )
    setLastProgress(nextLastProgress)

    if (action.kind === "progress") {
      setProgress(action.percent)
    } else if (action.kind === "failed") {
      tellAttemptFailure(
        task?.data,
        addonInstallFailure(
          t,
          accepted.title || t("notifications:_trn_addon_fallback_name")
        ),
        action.message
      )
      refreshWorldsAfter(action.code, ctx.queryClient, accepted.instanceId)
      batch(() => {
        setAcceptedTask(undefined)
        setProgress(null)
        setLastProgress(null)
      })
    } else if (action.kind === "completed" || action.kind === "dismissed") {
      if (action.kind === "completed" && action.showSuccessToast) {
        toast.success(
          accepted.copy
            ? t(accepted.copy.completion)
            : addonInstallCompletion(
                t,
                accepted.title || t("notifications:_trn_addon_fallback_name"),
                accepted.staged,
                accepted.server,
                accepted.world
              ),
          { duration: 2000 }
        )
      }
      batch(() => {
        setAcceptedTask(undefined)
        setProgress(null)
        setLastProgress(null)
      })
    }
  })

  const installedMod = createMemo(() =>
    props.addon
      ? findInstalledAddon(
          props.addon,
          props.selectedServerId
            ? { kind: "server", addons: props.selectedServerAddons ?? [] }
            : worldName() !== undefined
              ? { kind: "world", datapacks: targetWorld()?.datapacks ?? [] }
              : {
                  kind: "instance",
                  addons: props.selectedInstanceMods ?? [],
                  install: instanceInstallFor(props.selectedInstanceId)
                },
          scopedFileId(),
          props.linkedFile
        )
      : undefined
  )

  const holdsRequested = () =>
    isInstalledArtifact(installedMod(), scopedFileId())
  const places = createMemo(() =>
    asksWhere()
      ? readInstallPlaces(props.addon, worlds, holdsRequested())
      : undefined
  )
  const isInstalled = createMemo(() =>
    installedInInstance(holdsRequested(), asksWhere(), places())
  )

  /**
   * Installs into the server, the search's world, the world picked in the
   * "where" step (`into`), or else the instance.
   */
  const handleDownload = async (into?: ReadableWorld) => {
    if (!props.addon || versionUnread()) return

    // The newest click controls the UI: late responses of older ones are dropped.
    const beginRequest = (server?: string) => {
      const owner = Symbol()
      requestOwner = owner
      serverRequest = server
      setPendingRequest(true)
      return () => active && requestOwner === owner
    }
    const accept = (
      current: () => boolean,
      taskId: number,
      presentation: Omit<NonNullable<ReturnType<typeof acceptedTask>>, "taskId">
    ) => {
      if (!current()) return
      batch(() => {
        setPendingRequest(false)
        setProgress(null)
        setLastProgress(null)
        setAcceptedTask({ taskId, ...presentation })
      })
    }

    const serverId = props.selectedServerId
    if (serverId) {
      if (isInstalled()) return
      const request = [
        serverId,
        props.addon.platform,
        props.addon.id,
        serverFileId() ?? ""
      ].join(":")
      if (loading() && serverRequest === request) return
      const presentation = {
        title: props.addon.title,
        staged: false,
        server: true,
        copy: undefined
      }
      const current = beginRequest(request)
      try {
        const acceptedTask = await handleServerInstall(serverId)
        if (acceptedTask === undefined)
          throw new Error("Server install returned no task")
        if (!current()) return
        toast.success(
          addonDownloadingToServer(
            t,
            presentation.title || t("notifications:_trn_addon_fallback_name")
          ),
          { duration: 2000 }
        )
        accept(current, acceptedTask, presentation)
      } catch {
        // Error surfaced via global MutationCache.onError
      } finally {
        if (current()) setPendingRequest(false)
      }
      return
    }

    // Instance install path
    const instanceId = props.selectedInstanceId
    if (!instanceId || isInstalled()) return

    // A world install never falls back to the instance.
    if (into || worldName() !== undefined) {
      const world = into ?? readableWorld(targetWorld())
      if (!world || loading()) return
      const presentation = {
        title: props.addon.title,
        staged: false,
        server: false,
        copy: undefined,
        world: worldLabel(world),
        instanceId
      }
      const request = worldDatapackInstall(
        props.addon,
        instanceFileId(),
        instanceId,
        world
      )
      const current = beginRequest()
      try {
        const taskId = await installWorldDatapackMutation.mutateAsync(request)
        accept(current, taskId, presentation)
      } catch {
        // the global MutationCache.onError shows the error
      } finally {
        if (current()) setPendingRequest(false)
      }
      return
    }
    const attempt = captureInstallAttempt(
      instanceId,
      installedMod()?.id || null
    )
    if (!attempt) return
    const copy = worldVersionCopy(
      attempt.addonType,
      attempt.fileId,
      attempt.replacesMod
    )
    const current = beginRequest()
    try {
      if ((await maybeOpenShaderWizard(attempt)) !== "direct") return
      const sent = await resolveInstallAttempt(attempt)
      if (!sent) return
      let taskId: number
      if (sent.installLatest) {
        taskId = await installLatestModMutation.mutateAsync({
          instance_id: instanceId,
          mod_source: sent.latestModSource!
        })
      } else {
        const replacesMod = sent.replacesMod

        taskId = await installModMutation.mutateAsync({
          mod_source: sent.modSource!,
          instance_id: instanceId,
          install_deps: true,
          replaces_mod: replacesMod
        })
      }
      accept(current, taskId, {
        title: attempt.title,
        staged: attempt.staged,
        server: false,
        copy
      })
    } catch {
      // the global MutationCache.onError shows the error
    } finally {
      if (current()) setPendingRequest(false)
    }
  }

  // The "where" step: "waiting" after a click made before the worlds were read.
  const [where, setWhere] = createSignal<"closed" | "waiting" | "open">(
    "closed"
  )
  const showWhere = (next: ReturnType<typeof where>) => {
    const inUse = where() !== "closed"
    setWhere(next)
    if (inUse !== (next !== "closed"))
      props.onDropdownOpenChange?.(next !== "closed")
  }
  // Download is a menu trigger only when there is a choice: triggers act on
  // pointer down, plain buttons on click.
  const offersChoice = () => !versionUnread() && places()?.offers === "choice"
  /** Before the worlds are read it is unknown whether there is a choice, so wait. */
  const handlePlainClick = () => {
    if (versionUnread()) return
    if (!asksWhere() || places()) return handleDownload()
    if (!props.instanceLocked && !loading() && !isInstalled())
      showWhere("waiting")
  }
  // A waiting click or open step is dropped when the target changes.
  createEffect(
    on(
      () => [props.selectedInstanceId, props.selectedServerId, props.addon?.id],
      () => showWhere("closed"),
      { defer: true }
    )
  )
  onCleanup(() => {
    if (where() !== "closed") props.onDropdownOpenChange?.(false)
  })
  // Once the worlds are read, a waiting click opens the step, or installs into
  // the instance when no world is readable.
  createEffect(() => {
    const now = where()
    if (now === "closed") return
    const offered = places()
    if (now === "waiting" && asksWhere() && !offered) return
    if (offered?.offers === "choice") return showWhere("open")
    untrack(() => {
      showWhere("closed")
      if (now === "waiting" && offered?.offers === "instance")
        void handleDownload()
    })
  })

  const instanceButton = (onDownload: () => void) => (
    <InstallButton
      loading={() => loading() || where() === "waiting" || versionUnread()}
      progress={progress}
      isInstalled={isInstalled}
      instanceLocked={() => props.instanceLocked ?? false}
      unavailable={worldUnavailable()}
      // Installed with known worlds means no world is left to add it to.
      staged={
        instanceInstallFor(props.selectedInstanceId) === "datapack" &&
        worldName() === undefined &&
        !(places() && isInstalled())
      }
      copyPresentation={worldVersionCopy(
        props.addon?.type,
        instanceFileId(),
        installedMod()?.id
      )}
      fileId={instanceFileId()}
      linkedFileMismatch={linkedFileMismatch(props.selectedInstanceId)}
      installedMod={installedMod}
      onDownload={onDownload}
      size={props.size}
      iconOnly={props.iconOnly}
      testId={props.testId}
    />
  )

  return (
    <Switch>
      <Match when={props.selectedServerId}>
        <InstallButton
          loading={loading}
          progress={progress}
          isInstalled={isInstalled}
          instanceLocked={() => false}
          fileId={serverFileId()}
          linkedFileMismatch={mismatchFor(serverTarget())}
          installedMod={installedMod}
          onDownload={() => handleDownload()}
          size={props.size}
          iconOnly={props.iconOnly}
          testId={props.testId}
        />
      </Match>
      <Match when={!props.selectedInstanceId}>
        <InstanceDropdown
          addon={props.addon}
          linkedFileMismatch={linkedFileMismatch}
          filteredInstances={filteredInstances}
          shouldVirtualize={shouldVirtualize}
          searchQuery={searchQuery}
          setSearchQuery={setSearchQuery}
          hoveredInstanceId={hoveredInstanceId}
          setHoveredInstanceId={setHoveredInstanceId}
          instanceLoadingStates={instanceLoadingStates}
          clearInstanceLoadingState={clearInstanceLoadingState}
          handleInstanceSelection={handleInstanceSelection}
          handleWorldSelection={handleWorldSelection}
          picked={
            props.fileId !== undefined && props.fileId !== ""
              ? { datapackBuild: fileIsDatapackBuild() }
              : undefined
          }
          onDropdownOpenChange={props.onDropdownOpenChange}
          size={props.size}
          iconOnly={props.iconOnly}
        />
      </Match>
      <Match when={props.selectedInstanceId}>
        <Show when={offersChoice()} fallback={instanceButton(handlePlainClick)}>
          {/* The menu's trigger takes the click. */}
          <DropdownMenu
            open={where() === "open"}
            onOpenChange={(open) =>
              showWhere(
                open && !props.instanceLocked && !loading() ? "open" : "closed"
              )
            }
          >
            <DropdownMenuTrigger class="b-0 bg-transparent p-0">
              {instanceButton(() => {})}
            </DropdownMenuTrigger>
            <DropdownMenuContent class="w-80 p-0">
              <InstallPlacesStep
                places={places()}
                onWorld={(world) => {
                  showWhere("closed")
                  void handleDownload(world)
                }}
                onInstance={() => {
                  showWhere("closed")
                  void handleDownload()
                }}
              />
            </DropdownMenuContent>
          </DropdownMenu>
        </Show>
      </Match>
    </Switch>
  )
}

export default ModDownloadButton
