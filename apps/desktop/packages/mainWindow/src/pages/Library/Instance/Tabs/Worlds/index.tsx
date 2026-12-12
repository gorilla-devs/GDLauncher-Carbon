import type {
  FEWorld,
  FEWorldDatapack,
  FEWorldMap,
  Mod,
  Progress
} from "@gd/core_module/bindings"
import { toast } from "@gd/ui"
import { useTransContext } from "@gd/i18n"
import { useParams } from "@solidjs/router"
import {
  Show,
  createEffect,
  createMemo,
  createSignal,
  on,
  onCleanup,
  untrack
} from "solid-js"
import { rspc } from "@/utils/rspcClient"
import { LOCAL_ERROR_TOAST } from "@/utils/mutationErrorToast"
import { useGDNavigate } from "@/managers/NavigationManager"
import { useModal } from "@/managers/ModalsManager"
import {
  addonOutcomeText,
  resolveTaskPoll
} from "@/components/ModDownloadButton/hooks/resolveTaskPoll"
import { tellAttemptFailure } from "@/components/AddonFailures/notice"
import useInstanceData from "../../instance.data"
import { useAddonMutations } from "../Addons/hooks/useAddonMutations"
import WorldsSidebar, { WorldsNone } from "./WorldsSidebar"
import WorldDatapacks from "./WorldDatapacks"
import { datapackCopies, sameDatapackProject } from "./datapackCopies"
import { toastUpdateFailures } from "./updateFailures"
import { isMapFilled, setMapFilled } from "./WorldsRouteWrapper"
import { changesBlocked } from "@/pages/Library/shared/addons/components/ChangesBlocked"
import { asksBeforeDeletingAddons } from "@/utils/addonDeletion"
import { deletionTarget } from "@/utils/deletionTarget"
import { createDeleteGuard } from "@/utils/deleteGuard"
import { worldLabel } from "@/utils/worldLabel"

const noop = () => {}

/** A map with the instance and folder it was read for. */
type ReadFor = FEWorldMap & { readFor: string | undefined }

const Worlds = () => {
  const [t] = useTransContext()
  const params = useParams<{ id: string }>()
  const navigator = useGDNavigate()
  const modalsContext = useModal()
  const ctx = rspc.useContext()
  const routeData = useInstanceData()
  const instanceId = () => parseInt(params.id, 10)

  // Failures show in the list with a retry, not as a toast.
  const worlds = rspc.createQuery(() => ({
    queryKey: ["instance.getWorlds", instanceId()],
    meta: LOCAL_ERROR_TOAST
  }))
  const instanceMods = rspc.createQuery(() => ({
    queryKey: ["instance.getInstanceMods", instanceId()]
  }))
  const settings = rspc.createQuery(() => ({
    queryKey: ["settings.getSettings"]
  }))
  const worldCopy = rspc.createQuery(() => ({
    queryKey: ["instance.getWorldCopy", instanceId()]
  }))

  // The core refreshes names and update arrows of the watched instance only.
  const prioritizeCache = rspc.createMutation(() => ({
    mutationKey: ["instance.prioritizeInstanceCache"]
  }))
  // The tab stays mounted when the instance changes.
  createEffect(
    on(instanceId, (id) => {
      if (!isNaN(id)) prioritizeCache.mutate(id)
    })
  )

  const openWorldFolder = rspc.createMutation(() => ({
    mutationKey: ["instance.openWorldFolder"]
  }))
  const renameWorld = rspc.createMutation(() => ({
    mutationKey: ["instance.renameWorld"]
  }))
  const updateWorldDatapack = rspc.createMutation(() => ({
    mutationKey: ["instance.updateWorldDatapack"]
  }))
  const updateEverywhere = rspc.createMutation(() => ({
    mutationKey: ["instance.updateDatapackEverywhere"]
  }))
  const deleteWorldDatapack = rspc.createMutation(() => ({
    mutationKey: ["instance.deleteWorldDatapack"]
  }))
  const duplicateWorld = rspc.createMutation(() => ({
    mutationKey: ["instance.duplicateWorld"]
  }))
  const cancelWorldCopy = rspc.createMutation(() => ({
    mutationKey: ["instance.cancelWorldCopy"]
  }))

  // A played world's map is read again with the lists, unless the selection
  // moved meanwhile.
  const refetchAll = async () => {
    const mapBefore = mapKey()
    await Promise.all([worlds.refetch(), instanceMods.refetch()])
    if (mapWanted() && mapKey() === mapBefore) void worldMap.refetch()
  }

  // Worlds are addon rows in the core, so deletion goes through the Addons flow.
  const addonMutations = useAddonMutations(
    refetchAll,
    {
      optimisticToggleAddon: noop,
      optimisticDeleteAddon: noop,
      optimisticDeleteAddons: noop,
      optimisticUpdateAddon: noop,
      rollbackToServerState: noop,
      startUpdatingMod: noop,
      stopUpdatingMod: noop
    },
    noop
  )

  // Kept by name so refetches keep the selection; falls back to the first world.
  const [selectedName, setSelectedName] = createSignal<string>()
  // During a rename, until the lists show the new folder.
  const [following, setFollowing] = createSignal<{ from: string; to: string }>()
  createEffect(
    on(
      () => params.id,
      () => {
        setSelectedName(undefined)
        setFollowing(undefined)
      },
      { defer: true }
    )
  )
  const worldList = (): FEWorld[] => worlds.data ?? []
  const byName = (name: string | undefined) =>
    worldList().find((world) => world.name === name)
  const selected = () => {
    const follow = following()
    return (
      byName(selectedName()) ??
      (follow && selectedName() === follow.from
        ? byName(follow.to)
        : undefined) ??
      worldList()[0]
    )
  }
  const worldRow = (world: FEWorld) =>
    (instanceMods.data ?? []).find((row) => row.id === world.addon_id)

  // A world keeps its map while selected, also through a rename.
  let mapCount = 0
  const mapSession = createMemo<
    { id: number; instance: number; world: string } | undefined
  >((previous) => {
    const world = selected()
    if (typeof world?.identity !== "string") return undefined
    const instance = instanceId()
    if (previous?.instance === instance) {
      if (previous.world === world.name) return previous
      const follow = following()
      if (follow?.from === previous.world && follow.to === world.name)
        return { ...previous, world: world.name }
    }
    return { id: ++mapCount, instance, world: world.name }
  })
  const mapId = () => mapSession()?.id
  const mapKey = () => {
    const session = mapSession()
    return session && `${session.instance}/${session.world}`
  }
  // Reading lists region files, so wait until the panel is on screen once.
  const [mapOnScreen, setMapOnScreen] = createSignal(false)
  const [mapSeen, setMapSeen] = createSignal<number>()
  createEffect(() => {
    const id = mapId()
    if (id !== undefined && mapOnScreen()) setMapSeen(id)
  })
  const mapWanted = () =>
    mapId() !== undefined && (mapOnScreen() || mapSeen() === mapId())
  const worldMap = rspc.createQuery(() => {
    const key = mapKey()
    return {
      queryKey: [
        "instance.getWorldMap",
        { instance_id: instanceId(), world: mapSession()?.world ?? "" }
      ],
      enabled: mapWanted(),
      // Tag each answer with its key so one world's facts never show for another.
      select: (map: FEWorldMap): FEWorldMap => {
        const owned: ReadFor = { ...map, readFor: key }
        return owned
      }
    }
  })
  // Playing changes the world: read the map again when the game ends.
  createEffect(
    on(
      () => routeData.instanceDetails.data?.state?.state === "running",
      (running, wasRunning) => {
        if (wasRunning && !running && mapWanted()) void worldMap.refetch()
      }
    )
  )
  // Right after a key change the query can still hold the previous key's
  // answer, so show facts only under their own key.
  const mapShown = createMemo<{ id: number; map: FEWorldMap } | undefined>(
    (previous) => {
      const id = mapId()
      const key = mapKey()
      if (id === undefined || key === undefined) return undefined
      const data = worldMap.data
      if (data && (data as ReadFor).readFor === key)
        return previous?.id === id && previous.map === data
          ? previous
          : { id, map: data }
      return previous?.id === id ? previous : undefined
    }
  )
  const mapFacts = () => mapShown()?.map
  const [chosenDimension, setChosenDimension] = createSignal<{
    id: number
    dimension: string
  }>()
  const mapDimension = () => {
    const ids = mapFacts()?.dimensions.map((d) => d.id) ?? []
    const chosen = chosenDimension()
    if (chosen && chosen.id === mapId() && ids.includes(chosen.dimension))
      return chosen.dimension
    const player = mapFacts()?.player?.dimension
    return player && ids.includes(player) ? player : ids[0]
  }
  // Another world, or nothing to map, gives the tab back.
  createEffect(on(mapId, () => setMapFilled(false), { defer: true }))
  createEffect(() => {
    if (!mapFacts()?.dimensions.length || mapFacts()?.unmappable)
      setMapFilled(false)
  })
  onCleanup(() => setMapFilled(false))

  const blocked = () => changesBlocked(routeData.instanceDetails.data)

  const [pending, setPending] = createSignal<ReadonlySet<string>>(new Set())
  const isPending = (id: string) => pending().has(id)
  const markPending = (ids: string[], value: boolean) =>
    setPending((previous) => {
      const next = new Set(previous)
      for (const id of ids) {
        if (value) next.add(id)
        else next.delete(id)
      }
      return next
    })
  createEffect(
    on(
      () => params.id,
      () => setPending(new Set<string>()),
      { defer: true }
    )
  )

  let disposed = false
  const timers = new Set<ReturnType<typeof setTimeout>>()
  onCleanup(() => {
    disposed = true
    timers.forEach((timer) => clearTimeout(timer))
    timers.clear()
  })
  const isCurrent = (id: number) => !disposed && instanceId() === id

  /** Waits for an update task to end and reports a failure. */
  const waitForTask = (taskId: number, id: number) =>
    new Promise<void>((resolve) => {
      const poll = async () => {
        if (!isCurrent(id)) return resolve()
        try {
          const outcome = await ctx.client.query([
            "vtask.getTaskOutcome",
            taskId
          ])
          const { action } = resolveTaskPoll(outcome, null, false)
          if (action.kind === "failed")
            tellAttemptFailure(
              outcome,
              addonOutcomeText("content:_trn_addon_update_failed"),
              action.message
            )
          if (
            action.kind === "failed" ||
            action.kind === "completed" ||
            action.kind === "dismissed"
          )
            return resolve()
        } catch {
          /* A failed read does not mean it finished. */
        }
        if (!isCurrent(id)) return resolve()
        const timer = setTimeout(() => {
          timers.delete(timer)
          void poll()
        }, 500)
        timers.add(timer)
      }
      void poll()
    })

  const updateHere = async (pack: FEWorldDatapack) => {
    const id = instanceId()
    markPending([pack.id], true)
    try {
      const taskId = await updateWorldDatapack.mutateAsync({
        instance_id: id,
        id: pack.id
      })
      await waitForTask(taskId, id)
    } catch {
      /* The global handler shows the refusal. */
    } finally {
      if (isCurrent(id)) {
        markPending([pack.id], false)
        void refetchAll()
      }
    }
  }

  const updateEverywhereFrom = async (pack: FEWorldDatapack) => {
    const id = instanceId()
    const copies = worldList()
      .flatMap((world) => world.datapacks)
      .filter(
        (copy) =>
          copy.id === pack.id ||
          (copy.has_update && sameDatapackProject(copy, pack))
      )
      .map((copy) => copy.id)
    markPending(copies, true)
    try {
      const results = await updateEverywhere.mutateAsync({
        instance_id: id,
        origin: { World: pack.id }
      })
      toastUpdateFailures(results, worldList())
    } catch {
      /* The global handler shows the refusal. */
    } finally {
      if (isCurrent(id)) {
        markPending(copies, false)
        void refetchAll()
      }
    }
  }

  const remove = (pack: FEWorldDatapack): Promise<void> | undefined => {
    // Like any addon, only a pack that would be gone for good asks first.
    const question = [
      {
        name: pack.filename,
        downloadable: !!(pack.curseforge || pack.modrinth) && !pack.is_folder
      }
    ]
    const where = deletionTarget(settings.data?.deletionThroughRecycleBin)
    if (asksBeforeDeletingAddons(question, where)) {
      modalsContext?.openModal(
        { name: "confirmAddonDeletion" },
        { addons: question, onConfirm: () => void performRemove(pack) }
      )
      return
    }
    return performRemove(pack)
  }

  const performRemove = async (pack: FEWorldDatapack) => {
    const id = instanceId()
    markPending([pack.id], true)
    try {
      await deleteWorldDatapack.mutateAsync({ instance_id: id, id: pack.id })
    } catch {
      /* The global handler shows the refusal. */
    } finally {
      if (isCurrent(id)) {
        markPending([pack.id], false)
        void refetchAll()
      }
    }
  }

  /** Throws on refusal so the name field stays open. */
  const rename = async (world: FEWorld, name: string) => {
    // The field closes for unreadable worlds; this only catches a race.
    if (world.identity === null) throw new Error("The world cannot be read")
    const id = instanceId()
    const folder = await renameWorld.mutateAsync({
      instance_id: id,
      world: world.name,
      identity: world.identity,
      name
    })
    if (!isCurrent(id)) return
    // Follow the renamed folder, unless the player picked another world.
    const follow =
      selected()?.name === world.name
        ? { from: world.name, to: folder }
        : undefined
    if (follow) {
      setSelectedName(follow.from)
      setFollowing(follow)
    }
    try {
      await refetchAll()
    } finally {
      if (follow && isCurrent(id) && following() === follow) {
        if (selectedName() === follow.from) setSelectedName(follow.to)
        setFollowing(undefined)
      }
    }
  }

  // Each copy task is followed once, by the instance that started it.
  const followedCopies = new Set<number>()
  const [endedCopies, setEndedCopies] = createSignal<ReadonlySet<number>>(
    new Set()
  )
  const [copyPercent, setCopyPercent] = createSignal<{
    task: number
    percent: number
  }>()
  // A requested copy not yet reported by the query.
  const [starting, setStarting] = createSignal<{
    id: number
    source: string
    task?: number
  }>()
  const endStarting = (task: number) => {
    if (starting()?.task === task) setStarting(undefined)
  }
  createEffect(() => {
    const task = worldCopy.data?.task
    if (task !== undefined) untrack(() => endStarting(task))
  })

  // Nothing to choose from: the tab says so across its whole width.
  const noWorlds = () =>
    !worlds.isLoading &&
    !(worlds.isError && !worlds.data) &&
    worldList().length === 0 &&
    !runningCopy()

  const runningCopy = () => {
    const copy = worldCopy.data
    return copy && !endedCopies().has(copy.task) ? copy : undefined
  }
  const copySource = () => {
    const start = starting()
    return (
      runningCopy()?.source ??
      (start?.id === instanceId() ? start.source : undefined)
    )
  }
  const copyRunning = () => copySource() !== undefined

  const selectCopy = (
    name: string,
    before: ReadonlySet<string> | undefined
  ) => {
    const named = worldList().filter((world) => worldLabel(world) === name)
    const copy = before
      ? named.find((world) => !before.has(world.name))
      : named.length === 1
        ? named[0]
        : undefined
    if (copy) setSelectedName(copy.name)
  }

  /**
   * Follows a copy's task: progress while it runs, selects the copy when done,
   * reports a failure once. `started`: this tab asked for it.
   */
  const followCopy = (
    task: number,
    id: number,
    copy: { source: string; name: string },
    started = false
  ) => {
    if (followedCopies.has(task) || endedCopies().has(task)) return
    followedCopies.add(task)
    // Failures while the tab was closed belong to the failures panel.
    let seenRunning = started
    // The copy appears only at its end, so the current list lacks it.
    const folders = () =>
      worlds.data && new Set(worlds.data.map((world) => world.name))
    let before = folders()
    let lastProgress: Progress | null = null
    // Followed again when the tab shows that instance.
    const leave = () => {
      followedCopies.delete(task)
      endStarting(task)
    }
    const end = () => {
      followedCopies.delete(task)
      endStarting(task)
      setEndedCopies((previous) => new Set(previous).add(task))
    }
    const poll = async () => {
      if (!isCurrent(id)) return leave()
      let outcome
      try {
        outcome = await ctx.client.query(["vtask.getTaskOutcome", task])
      } catch {
        /* Read again. */
      }
      if (!isCurrent(id)) return leave()
      const result = resolveTaskPoll(outcome, lastProgress, false)
      lastProgress = result.nextLastProgress
      const { action } = result
      before ??= folders()
      if (outcome?.type === "Running") seenRunning = true
      if (action.kind === "progress")
        setCopyPercent({ task, percent: action.percent })
      else if (action.kind === "completed") {
        // Select the copy, unless the player picked another world meanwhile.
        try {
          await refetchAll()
          if (isCurrent(id) && selected()?.name === copy.source)
            selectCopy(copy.name, before)
        } finally {
          end()
        }
        return
      } else if (action.kind === "dismissed") {
        // Cancelled: nothing to say.
        end()
        void refetchAll()
        return
      } else if (action.kind === "failed") {
        end()
        // An end that cannot be read (core restarted) is reported as a copy failure.
        const failed = outcome?.type === "Failed"
        if (failed && !seenRunning) {
          void refetchAll()
          return
        }
        // Stays until the player closes it.
        tellAttemptFailure(
          outcome,
          t("instances:_trn_duplicate_failed", {
            name: copy.name,
            interpolation: { escapeValue: false }
          }),
          ""
        )
        void refetchAll()
        return
      }
      const timer = setTimeout(() => {
        timers.delete(timer)
        void poll()
      }, 500)
      timers.add(timer)
    }
    void poll()
  }

  // Also follow copies started elsewhere or before the tab opened.
  createEffect(() => {
    const copy = worldCopy.data
    if (copy) untrack(() => followCopy(copy.task, instanceId(), copy))
  })

  /** Fits the core's 64 character limit by shortening the label, not the pattern. */
  const copyName = (label: string) => {
    const named = (name: string) =>
      t("content:_trn_worlds.copy_name", {
        name,
        interpolation: { escapeValue: false }
      })
    // Code points, as the core counts, so no emoji is split.
    const room = 64 - Array.from(named("")).length
    const kept = Array.from(label)
      .slice(0, Math.max(room, 0))
      .join("")
      .trimEnd()
    return named(kept).trim()
  }

  const duplicate = async (world: FEWorld) => {
    if (world.identity === null || copyRunning()) return
    const id = instanceId()
    const name = copyName(worldLabel(world))
    const start = { id, source: world.name }
    setStarting(start)
    try {
      const task = await duplicateWorld.mutateAsync({
        instance_id: id,
        world: world.name,
        identity: world.identity,
        name
      })
      if (starting() === start) {
        if (isCurrent(id) && !endedCopies().has(task)) {
          setStarting({ ...start, task })
          followCopy(task, id, { source: world.name, name }, true)
        } else setStarting(undefined)
      }
      if (worldCopy.data?.task === task) endStarting(task)
    } catch {
      if (starting() === start) setStarting(undefined)
      /* The global handler shows the refusal. */
    }
  }

  const worldParam = (world: FEWorld) => encodeURIComponent(world.name)

  /**
   * Opens the versions of `source`, asking which platform when both know it.
   * With `world`, the picked version goes into that world.
   */
  const openVersions = (
    name: string,
    source: Pick<Mod, "curseforge" | "modrinth">,
    world?: FEWorld
  ) => {
    const go = (platform: "curseforge" | "modrinth") => {
      const project =
        platform === "curseforge"
          ? source.curseforge!.project_id
          : source.modrinth!.project_id
      const into = world ? `&world=${worldParam(world)}` : ""
      navigator.navigate(
        `/addon/${project}/${platform}/versions?instanceId=${params.id}${into}`
      )
    }
    if (source.curseforge && source.modrinth) {
      modalsContext?.openModal(
        { name: "platformSelection" },
        { modName: name, onSelectPlatform: go }
      )
    } else if (source.curseforge) go("curseforge")
    else if (source.modrinth) go("modrinth")
  }

  const switchVersion = (world: FEWorld, pack: FEWorldDatapack) =>
    openVersions(pack.name ?? pack.filename, pack, world)

  // Each Delete waits for the previous one, since rows shift into its place.
  const deletes = createDeleteGuard()

  const deleteWorld = (world: FEWorld) => {
    const row = worldRow(world)
    const target: Mod = row ?? {
      id: world.addon_id,
      filename: world.name,
      enabled: true,
      addon_type: "worlds",
      metadata: null,
      curseforge: null,
      modrinth: null,
      has_update: false,
      is_duplicate: false,
      file_size: 0
    }
    return addonMutations.handleDeleteMod(target, worldLabel(world))
  }

  const openOnPlatform = (
    world: FEWorld,
    platform: "curseforge" | "modrinth",
    where: "app" | "browser"
  ) => {
    const row = worldRow(world)
    if (platform === "curseforge" && row?.curseforge) {
      if (where === "app")
        navigator.navigate(`/addon/${row.curseforge.project_id}/curseforge`)
      else
        window.open(
          `https://www.curseforge.com/minecraft/worlds/${row.curseforge.urlslug}`,
          "_blank"
        )
    } else if (platform === "modrinth" && row?.modrinth) {
      if (where === "app")
        navigator.navigate(`/addon/${row.modrinth.project_id}/modrinth`)
      else
        window.open(
          `https://modrinth.com/project/${row.modrinth.project_id}`,
          "_blank"
        )
    }
  }

  return (
    <div class="border-darkSlate-600 border-t-solid flex h-full w-full overflow-hidden border">
      <Show when={!noWorlds()} fallback={<WorldsNone />}>
        <WorldsSidebar
          worlds={worldList()}
          selected={selected()?.name}
          onSelect={setSelectedName}
          isLoading={worlds.isLoading}
          isError={worlds.isError && !worlds.data}
          onRetry={() => void worlds.refetch()}
          copy={
            runningCopy() && {
              source: runningCopy()!.source,
              name: runningCopy()!.name,
              // Copied files are still synced after 100%.
              percent:
                copyPercent()?.task === runningCopy()!.task
                  ? Math.min(copyPercent()!.percent, 99)
                  : null,
              onCancel: () => cancelWorldCopy.mutate(instanceId())
            }
          }
        />
        <Show when={selected()}>
          {(world) => (
            <WorldDatapacks
              instanceId={instanceId()}
              world={world()}
              worldRow={worldRow(world())}
              blocked={blocked()}
              deletesWaiting={deletes.busy()}
              beingCopied={copySource() === world().name}
              copyRunning={copyRunning()}
              isPending={isPending}
              copiesWithUpdate={(pack) =>
                datapackCopies(worldList(), instanceMods.data ?? [], pack)
                  .withUpdate
              }
              actions={{
                openFolder: () =>
                  openWorldFolder.mutate({
                    instance_id: instanceId(),
                    world: world().name
                  }),
                duplicate: () => void duplicate(world()),
                rename: (name) => rename(world(), name),
                deleteWorld: deletes.press(() => deleteWorld(world())),
                copyName: () => {
                  void window.navigator.clipboard.writeText(worldLabel(world()))
                  toast.success(t("notifications:_trn_copied_to_clipboard"))
                },
                updateWorld: (row) => {
                  if (blocked() || copySource() === world().name) return
                  // The global handler reports failures; the arrow returns after the refetch.
                  addonMutations.handleUpdateMod(row).catch(noop)
                },
                addDatapacks: () =>
                  navigator.navigate(
                    `/search/datapack?instanceId=${params.id}&world=${worldParam(world())}`
                  ),
                viewDetails: (row) =>
                  modalsContext?.openModal(
                    { name: "modDetails" },
                    { mod: row, instanceId: instanceId() }
                  ),
                // Another version of a downloaded world is saved as a new world.
                switchWorldVersion: (row) =>
                  openVersions(row.metadata?.name || row.filename, row),
                openInApp: (platform) =>
                  openOnPlatform(world(), platform, "app"),
                openInBrowser: (platform) =>
                  openOnPlatform(world(), platform, "browser"),
                updateHere: (pack) => void updateHere(pack),
                updateEverywhere: (pack) => void updateEverywhereFrom(pack),
                switchVersion: (pack) => switchVersion(world(), pack),
                remove: deletes.press((pack: FEWorldDatapack) => remove(pack))
              }}
              map={{
                get facts() {
                  return mapFacts()
                },
                get viewOf() {
                  return String(mapId())
                },
                get dimension() {
                  return mapDimension()
                },
                onDimension: (dimension) => {
                  const id = mapId()
                  if (id !== undefined) setChosenDimension({ id, dimension })
                },
                get filled() {
                  return isMapFilled()
                },
                onFill: setMapFilled,
                onScreen: setMapOnScreen
              }}
            />
          )}
        </Show>
      </Show>
    </div>
  )
}

export default Worlds
