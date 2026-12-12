import {
  For,
  Show,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  untrack,
  Accessor
} from "solid-js"
import { Trans } from "@gd/i18n"
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Input
} from "@gd/ui"
import { VList } from "@/components/VirtuaWrapper"
import { InstanceItem } from "./InstanceItem"
import { InstallPlacesStep } from "./InstallPlacesStep"
import { FEUnifiedSearchResult, Mod } from "@gd/core_module/bindings"
import { rspc } from "@/utils/rspcClient"
import { isModInstalledInInstance } from "../utils/instanceHelpers"
import { findInstalledAddon } from "@/utils/installedAddon"
import { LOCAL_ERROR_TOAST } from "@/utils/mutationErrorToast"
import {
  asksWhichWorld,
  canBeDatapack,
  installedInInstance,
  installPlaces,
  instanceInstall,
  PickedVersion,
  ReadableWorld,
  readInstallPlaces,
  WORLDS_STALE_TIME
} from "@/utils/worldTarget"
import useSearchContext from "@/components/SearchInputContext"

interface DropdownInstance {
  id: number
  name: string
  gameVersion: string
  modloader: string
  locked: boolean
  iconRevision: number | null
  iconUrl: string | null
}

interface InstanceDropdownProps {
  addon: FEUnifiedSearchResult | undefined
  filteredInstances: () => any[]
  shouldVirtualize: () => boolean
  searchQuery: Accessor<string>
  setSearchQuery: (query: string) => void
  hoveredInstanceId: Accessor<number | null>
  setHoveredInstanceId: (id: number | null) => void
  instanceLoadingStates: Accessor<Map<number, boolean>>
  clearInstanceLoadingState: (instanceId: number) => void
  handleInstanceSelection: (instanceId: number) => void
  /** Installs a data pack into a world; when set, an instance pick then asks which world. */
  handleWorldSelection?: (instanceId: number, world: ReadableWorld) => void
  /** A version chosen by hand rather than the one resolved for the instance. */
  picked?: PickedVersion
  /**
   * The game versions of a link's file that does not fit the instance (which
   * then gets its own version); undefined where the pin is kept.
   */
  linkedFileMismatch?: (instanceId: number) => readonly string[] | undefined
  onDropdownOpenChange?: (isOpen: boolean) => void
  size?: "small" | "medium" | "large"
  iconOnly?: boolean
}

export const InstanceDropdown = (props: InstanceDropdownProps) => {
  let inputRef: HTMLInputElement | undefined
  const [isDropdownOpen, setIsDropdownOpen] = createSignal(false)
  // A data pack's picked instance: the menu then asks where in it.
  const [pickedInstance, setPickedInstance] = createSignal<DropdownInstance>()
  const searchContext = useSearchContext()
  // A picked mod jar never asks: no world can take it.
  const asksForWorld = () =>
    !!props.handleWorldSelection &&
    props.picked?.datapackBuild !== false &&
    asksWhichWorld(props.addon, searchContext?.searchQuery().projectType)

  // A project that also ships as a mod installs into the instance depending
  // on the search, and in a data pack search on the instance's loaders.
  const installIn = (instance: DropdownInstance) =>
    instanceInstall(
      props.addon,
      {
        modloader: instance.modloader === "vanilla" ? null : instance.modloader,
        mc_version: instance.gameVersion || null
      },
      searchContext?.searchQuery().projectType,
      props.picked
    )
  const stagedIn = (instance: DropdownInstance) =>
    installIn(instance) === "datapack"
  // A project shipping both a mod and a data pack counts as held only in the
  // form a pick would install; others count any copy.
  const holds = (instance: DropdownInstance, mods: readonly Mod[]) =>
    !!props.addon &&
    (canBeDatapack(props.addon)
      ? !!findInstalledAddon(props.addon, {
          kind: "instance",
          addons: mods,
          install: installIn(instance)
        })
      : !!isModInstalledInInstance([...mods], props.addon))

  const handleOpenChange = (isOpen: boolean) => {
    setIsDropdownOpen(isOpen)
    props.onDropdownOpenChange?.(isOpen)
    if (!isOpen) {
      setPickedInstance(undefined)
      props.setSearchQuery("")
      props.setHoveredInstanceId(null)
    }
  }

  // A failed read falls back to the instance, so no toast.
  const pickedWorlds = rspc.createQuery(() => ({
    queryKey: ["instance.getWorlds", pickedInstance()?.id ?? 0],
    enabled: pickedInstance() !== undefined,
    staleTime: WORLDS_STALE_TIME,
    meta: LOCAL_ERROR_TOAST
  }))
  const pickedMods = rspc.createQuery(() => ({
    queryKey: ["instance.getInstanceMods", pickedInstance()?.id ?? 0],
    enabled: pickedInstance() !== undefined
  }))
  const pickedPlaces = createMemo(() => {
    const picked = pickedInstance()
    return picked &&
      (pickedWorlds.isError || pickedWorlds.data !== undefined) &&
      (pickedMods.isError || pickedMods.data !== undefined)
      ? installPlaces(
          props.addon,
          pickedWorlds.data,
          holds(picked, pickedMods.data ?? [])
        )
      : undefined
  })

  // The step stays only while it offers something. With no readable world the
  // pack goes into the instance and the menu stays on the list with progress.
  createEffect(() => {
    const picked = pickedInstance()
    const places = pickedPlaces()
    if (!picked || !places || places.offers === "choice") return
    untrack(() => {
      setPickedInstance(undefined)
      if (places.offers === "instance") props.handleInstanceSelection(picked.id)
    })
  })

  // Create a helper function to get instance mods for a specific instance
  const getInstanceModsQuery = (instanceId: number) => {
    return rspc.createQuery(() => ({
      queryKey: ["instance.getInstanceMods", instanceId],
      enabled:
        isDropdownOpen() &&
        props.filteredInstances().some((inst) => inst.id === instanceId)
    }))
  }

  createEffect(() => {
    const timer = setTimeout(() => {
      if (inputRef) {
        inputRef.focus()
        if (props.searchQuery()) {
          props.setSearchQuery("")
        }
      }
    }, 10)

    onCleanup(() => clearTimeout(timer))
  })

  const renderInstance = (instance: DropdownInstance) => {
    // Create memos inside render function for proper reactivity (critical for SolidJS)
    const isLoading = createMemo(
      () => props.instanceLoadingStates().get(instance.id) || false
    )

    // Get the query for this specific instance
    const instanceQuery = getInstanceModsQuery(instance.id)

    const holdsInInstance = createMemo(() => {
      if (!instanceQuery || !props.addon) {
        return false
      }

      const mods = instanceQuery.data || []
      const isLoading = instanceQuery.isLoading
      const error = instanceQuery.error

      if (isLoading || error) {
        return false
      }

      return holds(instance, mods)
    })
    // Only rows that already hold the pack read worlds up front, to know if
    // anything is left to offer (each read scans the saves).
    const worldsQuery = rspc.createQuery(() => ({
      queryKey: ["instance.getWorlds", instance.id],
      enabled:
        asksForWorld() &&
        isDropdownOpen() &&
        holdsInInstance() &&
        props.filteredInstances().some((inst) => inst.id === instance.id),
      staleTime: WORLDS_STALE_TIME,
      meta: LOCAL_ERROR_TOAST
    }))
    const rowPlaces = () =>
      readInstallPlaces(props.addon, worldsQuery, holdsInInstance())
    const worldsSettled = () => rowPlaces() !== undefined
    const isInstalled = () =>
      installedInInstance(holdsInInstance(), asksForWorld(), rowPlaces())

    return (
      <InstanceItem
        // Installed with known worlds means no world is left to add it to.
        staged={
          stagedIn(instance) &&
          !(asksForWorld() && worldsSettled() && isInstalled())
        }
        instance={instance}
        isLoading={isLoading()}
        isInstalled={isInstalled()}
        linkedFileMismatch={props.linkedFileMismatch?.(instance.id)}
        hoveredInstanceId={props.hoveredInstanceId()}
        onSelect={(id) =>
          asksForWorld() && rowPlaces()?.worlds.length !== 0
            ? setPickedInstance(instance)
            : props.handleInstanceSelection(id)
        }
        onMouseEnter={props.setHoveredInstanceId}
        onMouseLeave={() => props.setHoveredInstanceId(null)}
      />
    )
  }

  return (
    <DropdownMenu onOpenChange={handleOpenChange}>
      <DropdownMenuTrigger>
        <Button
          class={props.iconOnly ? "" : "w-60"}
          variant="primary"
          size={props.size}
        >
          <div class="i-hugeicons:package-add h-5 w-5" />
          <Show when={!props.iconOnly}>
            <Trans key="instances:_trn_add_to_an_instance" />
          </Show>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent class="w-80 p-0">
        {/* Like an instance pick, a choice here keeps the menu on the list. */}
        <Show
          when={pickedInstance()}
          fallback={
            <>
              <div
                class="border-darkSlate-600 border-b p-2"
                onClick={(e) => {
                  e.stopPropagation()
                  if (inputRef) {
                    inputRef.focus()
                  }
                }}
                onKeyDown={(e) => e.stopPropagation()}
                onKeyUp={(e) => e.stopPropagation()}
              >
                <div style={{ height: "32px" }}>
                  <Input
                    ref={inputRef}
                    placeholder="Search instances..."
                    value={props.searchQuery()}
                    onInput={(e) => props.setSearchQuery(e.target.value)}
                    onClick={(e) => {
                      e.stopPropagation()
                      if (inputRef) {
                        inputRef.focus()
                      }
                    }}
                    onKeyDown={(e) => e.stopPropagation()}
                    onKeyUp={(e) => e.stopPropagation()}
                    icon={<div class="i-hugeicons:search-01 h-4 w-4" />}
                    variant="transparent"
                    class="h-full"
                  />
                </div>
              </div>

              <Show
                when={props.filteredInstances().length > 0}
                fallback={
                  <div class="text-lightSlate-400 px-2 py-3 text-center text-sm">
                    <Trans key="content:_trn_common.no_instances_found" />
                  </div>
                }
              >
                <DropdownMenuRadioGroup>
                  <Show
                    when={props.shouldVirtualize()}
                    fallback={
                      <div class="max-h-[300px] overflow-y-auto">
                        <For each={props.filteredInstances()}>
                          {(instance) => renderInstance(instance)}
                        </For>
                      </div>
                    }
                  >
                    <div class="h-[300px] overflow-hidden">
                      <VList
                        data={props.filteredInstances()}
                        class="h-full w-full"
                      >
                        {(item) => renderInstance(item)}
                      </VList>
                    </div>
                  </Show>
                </DropdownMenuRadioGroup>
              </Show>
            </>
          }
        >
          {(picked) => (
            <InstallPlacesStep
              places={pickedPlaces()}
              header={
                <>
                  <button
                    class="text-lightSlate-400 hover:text-lightSlate-100 flex w-full cursor-pointer items-center gap-2 border-none bg-transparent px-2 py-1.5 text-sm font-medium"
                    onClick={() => setPickedInstance(undefined)}
                  >
                    <div class="i-hugeicons:arrow-left-01 h-4 w-4 shrink-0" />
                    <span class="truncate">{picked().name}</span>
                  </button>
                  <DropdownMenuSeparator class="-mx-1" />
                </>
              }
              onWorld={(world) => {
                const id = picked().id
                setPickedInstance(undefined)
                props.handleWorldSelection?.(id, world)
              }}
              onInstance={() => {
                const id = picked().id
                setPickedInstance(undefined)
                props.handleInstanceSelection(id)
              }}
            />
          )}
        </Show>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
