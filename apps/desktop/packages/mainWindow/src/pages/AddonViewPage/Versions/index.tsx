import { useSearchParams } from "@solidjs/router"
import VersionRow from "./VersionRow"
import { rspc } from "@/utils/rspcClient"
import { useInfiniteVersionsQuery } from "@/components/InfiniteScrollVersionsQueryWrapper"
import { useContext, For, Show, createSignal } from "solid-js"
import { StickyHeaderHeightContext } from "@/pages/AddonViewPage"
import { Trans } from "@gd/i18n"
import { AddonContext } from "@/pages/AddonViewPage"
import { Button, Spinner, Skeleton } from "@gd/ui"
import { createVirtualizer } from "@tanstack/solid-virtual"
import { getModloaderDisplayName } from "@/utils/helpers"
import { extractErrorDisplay } from "@/utils/rspcErrorText"
import { TranslatedError } from "@/utils/translatedError"
import { worldTargetName } from "@/utils/worldTarget"
import useSearchContext from "@/components/SearchInputContext"

// Instance and server names render as text, so skip HTML escaping.
const noEscape = { escapeValue: false }

const Versions = () => {
  const searchContext = useSearchContext()
  const [searchParams] = useSearchParams<{
    instanceId: string
    serverId: string
    world: string
  }>()
  const mod = useContext(AddonContext)
  const stickyHeaderHeight = useContext(StickyHeaderHeightContext)

  const infiniteQuery = useInfiniteVersionsQuery()

  const rows = () => infiniteQuery.allRows()
  const hasError = () =>
    !!(
      mod?.error ||
      infiniteQuery.targetError ||
      infiniteQuery.infiniteQuery.error
    )
  // Why the instance or server could not be read: a translated reason of
  // the launcher's own, or the core's sentence for any other failure.
  const targetErrorKey = () => {
    const error = infiniteQuery.targetError
    return error instanceof TranslatedError ? error.key : undefined
  }
  const targetErrorText = () => {
    const error = infiniteQuery.targetError
    if (!error || error instanceof TranslatedError) return undefined
    return extractErrorDisplay(error).trim() || undefined
  }
  // "Fabric 1.20.1": what the target's own filters keep the list to.
  const describeFilters = (filters: {
    modLoaderType: string | null | undefined
    gameVersion: string | null | undefined
  }) =>
    [getModloaderDisplayName(filters.modLoaderType), filters.gameVersion]
      .filter(Boolean)
      .join(" ")
  const [retrying, setRetrying] = createSignal(false)
  const retryVersions = async () => {
    if (retrying()) return
    setRetrying(true)
    try {
      await Promise.all([
        Promise.resolve().then(() => mod?.refetch()),
        Promise.resolve().then(async () => {
          // Manual refetch bypasses Query's enabled flag. targetReady is
          // published only after the current scope/defaults are settled.
          // Recovering the target enables its new query, which fetches once.
          if (infiniteQuery.targetError) await infiniteQuery.retryTarget()
          else if (infiniteQuery.targetReady)
            await infiniteQuery.infiniteQuery.refetch()
        })
      ])
    } catch {
      // Query state/shared notifications retain the failure. Event handlers
      // must not leak an unhandled rejected retry promise.
    } finally {
      setRetrying(false)
    }
  }

  const instanceId = () => {
    if (!searchParams.instanceId) return undefined
    const id = parseInt(searchParams.instanceId, 10)
    return isNaN(id) ? undefined : id
  }

  const serverId = () => {
    if (!searchParams.serverId) return undefined
    const id = parseInt(searchParams.serverId, 10)
    return isNaN(id) ? undefined : id
  }

  const instanceMods = rspc.createQuery(() => ({
    queryKey: ["instance.getInstanceMods", instanceId() ?? 0],
    enabled: instanceId() !== undefined && instanceId()! > 0
  }))

  const instanceDetails = rspc.createQuery(() => ({
    queryKey: ["instance.getInstanceDetails", instanceId() ?? null],
    enabled: instanceId() !== undefined && instanceId()! > 0
  }))

  const world = () =>
    worldTargetName(
      instanceId(),
      mod?.data,
      searchParams.world,
      searchContext?.searchQuery().projectType
    )
  const worlds = rspc.createQuery(() => ({
    queryKey: ["instance.getWorlds", instanceId() ?? 0],
    enabled: world() !== undefined
  }))
  // A world target marks the version that world holds, not the instance's.
  const installedCopies = () =>
    world() !== undefined
      ? worlds.data?.find((entry) => entry.name === world())?.datapacks
      : instanceMods.data

  const installedMod = () => {
    for (const version of rows()) {
      const copies = installedCopies()
      if (copies) {
        for (const mod of copies) {
          if (
            mod.curseforge?.file_id.toString() === version?.fileId ||
            mod.modrinth?.version_id === version?.fileId
          ) {
            return {
              id: mod?.id,
              remoteId: version?.fileId.toString()
            }
          }
        }
      }
    }
  }

  let versionsContainerRef: HTMLDivElement | undefined

  const virtualizer = createVirtualizer({
    get count() {
      return rows().length
    },
    getScrollElement: () => {
      let element: HTMLElement | undefined = versionsContainerRef
      while (element?.parentElement) {
        const style = window.getComputedStyle(element.parentElement)
        if (
          style.overflow === "auto" ||
          style.overflow === "scroll" ||
          style.overflowY === "auto" ||
          style.overflowY === "scroll"
        ) {
          return element.parentElement
        }
        element = element.parentElement
      }
      return null
    },
    estimateSize: () => 70,
    overscan: 5
  })

  return (
    <div class="flex h-full flex-col" ref={versionsContainerRef}>
      <div
        class="bg-darkSlate-800 border-darkSlate-600 text-lightSlate-400 sticky z-20 mb-4 grid grid-cols-[4fr_130px_100px_120px_150px] gap-4 border-b px-6 pb-3 pt-4 text-xs font-medium uppercase tracking-wide"
        style={{ top: `${stickyHeaderHeight()}px` }}
      >
        <div>
          <Trans key="search:_trn_browser_table_headers.name" />
        </div>
        <div>
          <Trans key="search:_trn_browser_table_headers.published" />
        </div>
        <div>
          <Trans key="search:_trn_browser_table_headers.downloads" />
        </div>
        <div>
          <Trans key="search:_trn_browser_table_headers.type" />
        </div>
        <div class="text-right">
          <Trans key="content:_trn_actions" />
        </div>
      </div>
      <div class="flex-1 px-6">
        <Show when={hasError()}>
          <div
            role="alert"
            class="flex flex-col items-center gap-3 py-4 text-center"
          >
            <h3 class="text-lg font-semibold text-red-300">
              <Trans key="content:_trn_error_loading_versions" />
            </h3>
            <Show when={targetErrorKey()}>
              {(key) => (
                <p class="text-lightSlate-400 max-w-md text-sm">
                  <Trans key={key()} />
                </p>
              )}
            </Show>
            <Show when={targetErrorText()}>
              {(text) => (
                <p class="text-lightSlate-400 max-w-md text-sm">{text()}</p>
              )}
            </Show>
            <Button
              type="secondary"
              size="small"
              onClick={retryVersions}
              disabled={retrying()}
            >
              <div class="i-hugeicons:refresh mr-2 h-4 w-4" />
              <Trans key="general:_trn_retry" />
            </Button>
          </div>
        </Show>
        <Show
          when={mod?.data && rows().length > 0}
          fallback={
            <Show
              when={!hasError() && (mod?.isPending || infiniteQuery.isLoading)}
              fallback={
                <div class="flex flex-col items-center justify-center py-16 text-center">
                  <Show when={!hasError()}>
                    <Show
                      when={infiniteQuery.targetFilters}
                      fallback={
                        <span class="text-lightSlate-400">
                          <Trans key="content:_trn_no_versions_found" />
                        </span>
                      }
                    >
                      {(filters) => (
                        // The list is kept to what the instance or server
                        // runs. Say so, and offer the rest, as Override does.
                        <div
                          class="flex flex-col items-center gap-3"
                          data-testid="addon-versions-target-empty"
                        >
                          <span class="text-lightSlate-200">
                            <Trans
                              key="content:_trn_no_versions_for_target"
                              options={{
                                filters: describeFilters(filters()),
                                interpolation: noEscape
                              }}
                            />
                          </span>
                          <span class="text-lightSlate-400 max-w-md text-sm">
                            <Trans
                              key="content:_trn_no_versions_for_target_hint"
                              options={{
                                name: infiniteQuery.target.name ?? "",
                                interpolation: noEscape
                              }}
                            />
                          </span>
                          <Button
                            type="secondary"
                            size="small"
                            onClick={() => infiniteQuery.showAllVersions()}
                          >
                            <Trans key="content:_trn_show_all_versions" />
                          </Button>
                        </div>
                      )}
                    </Show>
                  </Show>
                </div>
              }
            >
              <Skeleton.addonVersionsTable />
            </Show>
          }
        >
          <div
            style={{
              height: `${virtualizer.getTotalSize()}px`,
              width: "100%",
              position: "relative"
            }}
          >
            <For each={virtualizer.getVirtualItems()}>
              {(virtualItem) => {
                const version = rows()[virtualItem.index]
                if (!version) return null

                if (
                  virtualItem.index >= rows().length - 5 &&
                  infiniteQuery.infiniteQuery.hasNextPage &&
                  !infiniteQuery.infiniteQuery.isFetchingNextPage
                ) {
                  infiniteQuery.infiniteQuery.fetchNextPage().catch(() => {})
                }

                return (
                  <div
                    style={{
                      position: "absolute",
                      top: "0",
                      left: "0",
                      width: "100%",
                      height: `${virtualItem.size}px`,
                      transform: `translateY(${virtualItem.start}px)`
                    }}
                    class="border-darkSlate-700 hover:bg-darkSlate-700/30 grid grid-cols-[4fr_130px_100px_120px_150px] gap-4 border-b py-2 transition-colors duration-150"
                    classList={{
                      "bg-green-500/5 border-green-500/20":
                        installedMod()?.remoteId.toString() ===
                        version?.fileId.toString()
                    }}
                    // Keyed by the platform's own file/version id, the same
                    // stable identifier `ModDownloadButton`'s `fileId` prop
                    // uses to pick this exact build (see
                    // `RowContainer.tsx`'s `fileId` memo) — not the row's
                    // display name, which is not guaranteed unique. A plain
                    // `<div>`, so this always reaches the DOM (unlike a
                    // `data-testid` passed as a prop to a `@gd/ui`
                    // component — see `selectors.ts`'s hazard 1). This
                    // virtualized list only mounts rows near the viewport,
                    // so a test targeting a specific `fileId` must pick one
                    // already rendered rather than assuming every id is
                    // reachable without scrolling.
                    data-testid="addon-version-row"
                    data-file-id={version.fileId}
                    // What this row is actually offering, so a test can assert
                    // the list on screen is the one scoped to the instance
                    // rather than inferring it from a network request that a
                    // warm cache legitimately skips.
                    data-date-published={version.datePublished}
                    data-game-versions={(version.gameVersions ?? []).join(",")}
                  >
                    <VersionRow
                      project={mod?.data}
                      modVersion={version}
                      installedFile={installedMod()}
                      instanceId={instanceId()}
                      serverId={serverId()}
                      world={world()}
                      type={mod?.data?.type}
                      instanceMods={instanceMods.data || undefined}
                      instanceDetails={instanceDetails.data || undefined}
                    />
                  </div>
                )
              }}
            </For>
          </div>
          <Show when={infiniteQuery.infiniteQuery.isFetchingNextPage}>
            <div class="flex h-20 items-center justify-center">
              <Spinner class="h-8 w-8" />
            </div>
          </Show>
        </Show>
      </div>
    </div>
  )
}

export default Versions
