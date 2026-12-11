import type { FEWorld } from "@gd/core_module/bindings"
import {
  Button,
  PRESS_CLASSES,
  Progress,
  Skeleton,
  Tooltip,
  TooltipContent,
  TooltipTrigger
} from "@gd/ui"
import { For, Match, Show, Switch } from "solid-js"
import { Trans, useTransContext } from "@gd/i18n"
import { worldNames } from "@/utils/worldLabel"

/** A world being duplicated, shown after the world it copies. */
export interface WorldsSidebarCopy {
  /** The folder name of the world being copied. */
  source: string
  /** The copy's in-game name. */
  name: string
  /** Null until the core knows how far it is. */
  percent: number | null
  onCancel: () => void
}

export interface WorldsSidebarProps {
  worlds: FEWorld[]
  selected: string | undefined
  onSelect: (_name: string) => void
  isLoading: boolean
  isError: boolean
  onRetry: () => void
  copy?: WorldsSidebarCopy
}

/** The copy is not a world yet: it cannot be selected, only cancelled. */
const CopyRow = (props: { copy: WorldsSidebarCopy }) => {
  const [t] = useTransContext()
  return (
    <div
      data-testid="world-copy"
      class="group relative box-border flex w-full items-center gap-2 rounded-md px-3 py-2"
    >
      <div class="flex min-w-0 flex-1 flex-col gap-1">
        <span class="text-lightSlate-500 truncate text-sm">
          {props.copy.name}
        </span>
        <span class="text-lightSlate-700 text-xs">
          {props.copy.percent === null
            ? t("content:_trn_worlds.copying_unknown")
            : t("content:_trn_worlds.copying", {
                percent: props.copy.percent
              })}
        </span>
        <Progress size="small" value={props.copy.percent ?? undefined} />
      </div>
      {/* Transparent rather than invisible, so Tab still reaches it. */}
      <div class="opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100">
        <Tooltip>
          <TooltipTrigger
            as="button"
            type="button"
            data-testid="world-copy-cancel"
            class="b-0 flex cursor-pointer bg-transparent p-0"
            onClick={() => props.copy.onCancel()}
          >
            <div class="i-hugeicons:cancel-01 text-lightSlate-500 h-5 w-5 transition-colors hover:text-red-400" />
          </TooltipTrigger>
          <TooltipContent>
            <Trans key="general:_trn_cancel" />
          </TooltipContent>
        </Tooltip>
      </div>
    </div>
  )
}

const WorldsSidebar = (props: WorldsSidebarProps) => {
  const names = () => worldNames(props.worlds)
  // Shown last when its world is not listed, so a running copy never hides.
  const copyOf = (name: string) =>
    props.copy?.source === name ? props.copy : undefined
  const unplacedCopy = () =>
    props.copy &&
    !props.worlds.some((world) => world.name === props.copy!.source)
      ? props.copy
      : undefined
  return (
    <div class="w-50 box-border flex h-full shrink-0 flex-col pr-6">
      <div class="box-border flex h-8 shrink-0 items-center gap-1.5 px-4 py-6">
        <span class="text-lightSlate-400 text-sm font-medium">
          <Trans key="content:_trn_tabs.worlds" />
        </span>
        <Show when={props.worlds.length > 0}>
          <span class="text-lightSlate-700 bg-darkSlate-700 rounded-full px-1.5 py-0.5 text-xs">
            {props.worlds.length}
          </span>
        </Show>
      </div>

      <Switch>
        <Match when={props.isError}>
          <div
            data-testid="worlds-load-failed"
            class="flex flex-col items-center gap-3 px-4 text-center"
          >
            <p class="text-lightSlate-600 m-0 text-sm">
              <Trans key="content:_trn_worlds.load_failed" />
            </p>
            <Button type="secondary" size="small" onClick={props.onRetry}>
              <Trans key="general:_trn_retry" />
            </Button>
          </div>
        </Match>
        <Match when={props.isLoading}>
          <Skeleton.logsList />
        </Match>
        <Match when={props.worlds.length > 0 || props.copy}>
          <div class="relative h-full overflow-y-auto">
            <For each={props.worlds}>
              {(world) => {
                const isSelected = () => props.selected === world.name
                const hasUpdate = () =>
                  world.datapacks.some((pack) => pack.has_update)
                return (
                  <>
                    <div
                      data-testid="world-entry"
                      data-world-name={world.name}
                      data-selected={isSelected()}
                      class={`group relative box-border flex w-full cursor-pointer items-center gap-2 rounded-md px-3 py-2 ${PRESS_CLASSES} ${isSelected() ? "bg-darkSlate-600" : "hover:bg-darkSlate-700"}`}
                      onClick={() => props.onSelect(world.name)}
                    >
                      <div class="flex min-w-0 flex-1 flex-col">
                        <span
                          class={`truncate text-sm ${isSelected() ? "text-lightSlate-100" : "text-lightSlate-500 group-hover:text-lightSlate-300"}`}
                        >
                          {names().get(world.name)?.label ?? world.name}
                          <Show when={names().get(world.name)?.folder}>
                            {(folder) => (
                              <span class="text-lightSlate-700 text-xs">
                                {" "}
                                {folder()}
                              </span>
                            )}
                          </Show>
                        </span>
                        <Show when={world.identity !== null}>
                          <span class="text-lightSlate-700 text-xs">
                            <Show
                              when={world.datapacks.length > 0}
                              fallback={
                                <Trans key="content:_trn_worlds.no_datapacks" />
                              }
                            >
                              <Trans
                                key="content:_trn_worlds.datapack_count"
                                options={{ count: world.datapacks.length }}
                              />
                            </Show>
                          </span>
                        </Show>
                      </div>
                      <Show when={hasUpdate()}>
                        <div
                          data-testid="world-entry-update"
                          class="i-hugeicons:download-02 h-4 w-4 shrink-0 text-green-500"
                        />
                      </Show>
                    </div>
                    <Show when={copyOf(world.name)}>
                      {(copy) => <CopyRow copy={copy()} />}
                    </Show>
                  </>
                )
              }}
            </For>
            <Show when={unplacedCopy()}>
              {(copy) => <CopyRow copy={copy()} />}
            </Show>
          </div>
        </Match>
      </Switch>
    </div>
  )
}

/** In place of the worlds column and the world, when there is no world. */
export function WorldsNone() {
  return (
    <div
      data-testid="worlds-none"
      class="flex h-full w-full flex-col items-center justify-center gap-3 px-6 text-center"
    >
      <div class="i-hugeicons:globe-02 text-lightSlate-700 h-12 w-12 opacity-60" />
      <p class="text-lightSlate-200 m-0 mt-1 text-lg font-semibold">
        <Trans key="content:_trn_worlds.none_title" />
      </p>
      <p class="text-lightSlate-600 m-0 text-sm">
        <Trans key="content:_trn_worlds.none_hint" />
      </p>
    </div>
  )
}

export default WorldsSidebar
