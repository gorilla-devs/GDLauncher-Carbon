import { getModloaderIcon } from "@/utils/sidebar"
import {
  ListInstance,
  CFFEModLoaderType,
  FESubtask
} from "@gd/core_module/bindings"
import { Show, createSignal } from "solid-js"
import { Trans, useTransContext } from "@gd/i18n"
import { rspc } from "@/utils/rspcClient"
import { useLaunchInstance } from "@/utils/launchInstance"
import { useInstallQueue } from "@/utils/installQueue"
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuGroup,
  ContextMenuGroupLabel,
  ContextMenuItem,
  ContextMenuPortal,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
  Tooltip,
  TooltipContent,
  TooltipTrigger
} from "@gd/ui"
import { useGDNavigate } from "@/managers/NavigationManager"
import { useModal } from "@/managers/ModalsManager"
import {
  setExportStep,
  setPayload
} from "@/managers/ModalsManager/modals/InstanceExport"
import { setCheckedFiles } from "@/managers/ModalsManager/modals/InstanceExport/atoms/ExportCheckboxParent"
import { setClickedInstanceId } from "../InstanceTile"
import useSearchContext from "../SearchInputContext"
import GdlFeatureContextMenuItem from "../GdlFeatureContextMenuItem"
import { BaseTile } from "../BaseTile"
import { isDuplicating, useDuplicateInstance } from "@/utils/duplicateInstance"
import { PlatformLogo } from "@/components/PlatformLogo"

interface Props {
  modloader: CFFEModLoaderType | null | undefined
  instance: ListInstance
  selected?: boolean
  isLoading?: boolean
  percentage?: number
  version: string | undefined | null
  /** Set when the instance is on the wrong Java: which one it needs. */
  javaNeed?: string
  img: string | undefined
  isInvalid?: boolean
  downloaded?: string
  totalDownload?: string
  isRunning?: boolean
  isQueued?: boolean
  isPreparing?: boolean
  isDeleting?: boolean
  subTasks?: FESubtask[] | undefined
  failError?: string
  /** Raw `LaunchState` tag ("inactive" | "queued" | "preparing" | "running" | "deleting"). */
  instanceState?: string
  /** True only when inactive with a non-null failed task; omit rather than "false" when not failed. */
  instanceFailed?: boolean
  instanceFailReason?: string
  identifier: string
  onClick?: (_e: MouseEvent) => void
  size: 1 | 2 | 3 | 4 | 5
  shouldSetViewTransition: boolean
  isNew?: boolean
  onHover?: () => void
  isMultiSelected?: boolean
  onToggleSelection?: () => void
  onDragStart?: (_e: PointerEvent) => void
  isDragging?: boolean
  isDragActive?: boolean
  selectedCount?: number
  onBatchDelete?: () => void
  onSelectExclusive?: () => void
  onDismissError?: () => void
}

const Tile = (props: Props) => {
  const searchContext = useSearchContext()
  const [t] = useTransContext()
  const navigate = useGDNavigate()
  const modalsContext = useModal()
  const [isMenuOpen, setIsMenuOpen] = createSignal(false)

  const { launch, launching } = useLaunchInstance()

  const killInstanceMutation = rspc.createMutation(() => ({
    mutationKey: ["instance.killInstance"]
  }))

  const openFolderMutation = rspc.createMutation(() => ({
    mutationKey: ["instance.openInstanceFolder"]
  }))

  const duplicateInstance = useDuplicateInstance()

  const setFavoriteMutation = rspc.createMutation(() => ({
    mutationKey: ["instance.setFavorite"]
  }))

  const isLoading = () => props.isLoading || launching()
  const isInQueue = () => props.isQueued
  const queue = useInstallQueue(
    () => props.instance.id,
    () => !!props.isQueued
  )

  const validInstance = () =>
    props.instance.status.status === "valid"
      ? props.instance.status.value
      : undefined

  // The file is fine, only written by a newer launcher: the tile says so
  // instead of calling the instance broken.
  const needsNewerVersion = () => {
    const status = props.instance.status
    return (
      status.status === "invalid" &&
      typeof status.value === "object" &&
      "JsonError" in status.value &&
      status.value.JsonError.type_ === "NewerFormat"
    )
  }

  // An instance whose instance.json is missing or broken can't run or be
  // edited: its menu keeps Open folder, Favorite and Delete.
  const unavailable = () =>
    isLoading() || isInQueue() || props.isDeleting || props.isInvalid

  const handlePlay = () => {
    if (props.isQueued || props.isPreparing || props.isInvalid) return
    if (props.isRunning) {
      killInstanceMutation.mutate(props.instance.id)
      return
    }
    launch(props.instance.id)
  }

  const handleDelete = () => {
    modalsContext?.openModal(
      { name: "confirmInstanceDeletion" },
      { id: props.instance.id, name: props.instance.name }
    )
  }

  const handleSettings = () => {
    setClickedInstanceId(props.identifier)
    requestAnimationFrame(() => {
      navigate.navigate(`/library/${props.instance.id}/settings`)
    })
  }

  const handleEdit = () => {
    modalsContext?.openModal(
      { name: "instanceCreation" },
      {
        id: props.instance.id,
        modloader: validInstance()?.modloader,
        title: props.instance.name,
        mcVersion: validInstance()?.mc_version,
        modloaderVersion: validInstance()?.modloader_version,
        img: props.img
      }
    )
  }

  const handleDuplicate = () => {
    if (!props.isInvalid) {
      duplicateInstance(props.instance.id, props.instance.name)
    }
  }

  const handleOpenFolder = () => {
    openFolderMutation.mutate({
      instance_id: props.instance.id,
      folder: "Root"
    })
  }

  return (
    <ContextMenu
      onOpenChange={(open) => {
        setIsMenuOpen(open)
        if (open && !props.isMultiSelected && props.onSelectExclusive) {
          props.onSelectExclusive()
        }
      }}
    >
      <ContextMenuContent>
        <Show
          when={props.isMultiSelected && (props.selectedCount ?? 0) > 1}
          fallback={
            <ContextMenuGroup>
              <ContextMenuGroupLabel>
                {props.instance.name}
              </ContextMenuGroupLabel>
              <ContextMenuSeparator />
              <Show
                when={isInQueue()}
                fallback={
                  <ContextMenuItem
                    class="flex items-center gap-2"
                    onClick={handlePlay}
                    disabled={unavailable()}
                  >
                    <div
                      class={`${props.isRunning ? "i-hugeicons:stop" : "i-hugeicons:play"} h-4 w-4`}
                    />
                    {props.isRunning
                      ? t("instances:_trn_stop")
                      : t("instances:_trn_action_play")}
                  </ContextMenuItem>
                }
              >
                <ContextMenuItem
                  class="flex items-center gap-2"
                  data-testid="instance-context-leave-queue"
                  onClick={queue.leave}
                >
                  <div class="i-hugeicons:cancel-01 h-4 w-4" />
                  {t("instances:_trn_leave_queue")}
                </ContextMenuItem>
              </Show>
              <ContextMenuItem
                class="flex items-center gap-2"
                onClick={handleEdit}
                disabled={unavailable()}
              >
                <div class="i-hugeicons:pencil-edit-01 h-4 w-4" />
                {t("instances:_trn_action_edit")}
              </ContextMenuItem>
              <ContextMenuItem
                class="flex items-center gap-2"
                onClick={handleSettings}
                disabled={unavailable()}
              >
                <div class="i-hugeicons:settings-01 h-4 w-4" />
                {t("instances:_trn_action_settings")}
              </ContextMenuItem>
              <ContextMenuItem
                class="flex items-center gap-2"
                closeOnSelect={false}
                onClick={() => {
                  setFavoriteMutation.mutate({
                    instance: props.instance.id,
                    favorite: !props.instance.favorite
                  })
                }}
              >
                <div
                  class="i-hugeicons:star h-4 w-4"
                  classList={{
                    "text-yellow-500": props.instance.favorite
                  }}
                />
                {props.instance.favorite
                  ? t("instances:_trn_remove_favorite")
                  : t("instances:_trn_add_favorite")}
              </ContextMenuItem>
              <GdlFeatureContextMenuItem
                icon={<div class="i-ri:share-line h-4 w-4" />}
                onClick={() => {
                  modalsContext?.openModal(
                    { name: "shareInstance" },
                    { instanceId: props.instance.id }
                  )
                }}
                disabled={unavailable()}
              >
                {t("instances:_trn_instance_share.title")}
              </GdlFeatureContextMenuItem>
              <ContextMenuItem
                class="flex items-center gap-2"
                onClick={() => {
                  const instanceId = props.instance.id
                  searchContext?.setSelectedInstanceId(instanceId)
                  setPayload({
                    target: "Curseforge",
                    save_path: undefined,
                    self_contained_addons_bundling: false,
                    filter: { entries: {} },
                    instance_id: instanceId
                  })
                  setExportStep(0)
                  setCheckedFiles([])
                  modalsContext?.openModal(
                    { name: "exportInstance" },
                    { instanceId: instanceId }
                  )
                }}
                disabled={unavailable()}
              >
                <div class="i-hugeicons:file-export h-4 w-4" />
                {t("instances:_trn_export_instance")}
              </ContextMenuItem>
              <ContextMenuSeparator />
              <ContextMenuSub>
                <ContextMenuSubTrigger data-testid="instance-context-more">
                  {t("instances:_trn_more_options")}
                </ContextMenuSubTrigger>
                <ContextMenuPortal>
                  <ContextMenuSubContent>
                    <ContextMenuItem
                      class="flex items-center gap-2"
                      onClick={handleOpenFolder}
                    >
                      <div class="i-hugeicons:folder-open h-4 w-4" />
                      {t("instances:_trn_action_open_folder")}
                    </ContextMenuItem>
                    <ContextMenuItem
                      class="flex items-center gap-2"
                      onClick={() => {
                        navigate.navigate(`/library/${props.instance.id}/logs`)
                      }}
                    >
                      <div class="i-hugeicons:file-script h-4 w-4" />
                      {t("instances:_trn_view_logs")}
                    </ContextMenuItem>
                    <ContextMenuItem
                      class="flex items-center gap-2"
                      onClick={() => {
                        navigate.navigate(
                          `/library/${props.instance.id}/addons`
                        )
                      }}
                    >
                      <div class="i-hugeicons:puzzle h-4 w-4" />
                      {t("instances:_trn_view_mods")}
                    </ContextMenuItem>
                    {!props.isInvalid && (
                      <ContextMenuItem
                        class="flex items-center gap-2"
                        onClick={handleDuplicate}
                        data-testid="tile-duplicate"
                        disabled={
                          isLoading() ||
                          isInQueue() ||
                          props.isDeleting ||
                          isDuplicating(props.instance.id)
                        }
                      >
                        <div class="i-hugeicons:copy-01 h-4 w-4" />
                        {t("instances:_trn_action_duplicate")}
                      </ContextMenuItem>
                    )}
                    <ContextMenuItem
                      class="flex items-center gap-2"
                      data-testid="instance-context-repair"
                      onClick={() => {
                        modalsContext?.openModal(
                          { name: "repairModpack" },
                          {
                            id: props.instance.id,
                            name: props.instance.name,
                            isServer: false
                          }
                        )
                      }}
                      disabled={
                        !validInstance()?.modpack ||
                        isLoading() ||
                        isInQueue() ||
                        props.isDeleting
                      }
                    >
                      <div class="i-hugeicons:refresh h-4 w-4" />
                      {t("instances:_trn_instance_settings.repair")}
                    </ContextMenuItem>
                  </ContextMenuSubContent>
                </ContextMenuPortal>
              </ContextMenuSub>
              <ContextMenuSeparator />
              <ContextMenuItem
                data-testid="instance-context-delete"
                class="flex items-center gap-2"
                onClick={handleDelete}
                disabled={isLoading() || isInQueue() || props.isDeleting}
              >
                <div class="i-hugeicons:delete-02 h-4 w-4" />
                {t("instances:_trn_action_delete")}
              </ContextMenuItem>
            </ContextMenuGroup>
          }
        >
          <ContextMenuGroup>
            <ContextMenuGroupLabel>
              {t("content:_trn_selected_count", {
                count: props.selectedCount
              })}
            </ContextMenuGroupLabel>
            <ContextMenuSeparator />
            <ContextMenuItem
              class="flex items-center gap-2"
              onClick={() => props.onBatchDelete?.()}
            >
              <div class="i-hugeicons:delete-02 h-4 w-4" />
              {t("content:_trn_delete_selected")}
            </ContextMenuItem>
          </ContextMenuGroup>
        </Show>
      </ContextMenuContent>
      <ContextMenuTrigger
        data-testid="instance-tile"
        data-instance-name={props.instance.name}
        data-instance-state={props.instanceState}
        data-instance-failed={props.instanceFailed ? "true" : undefined}
        data-instance-fail-reason={props.instanceFailReason || undefined}
      >
        <BaseTile
          name={props.instance.name}
          decorationKey={`instance:${props.instance.id}`}
          size={props.size}
          img={props.img}
          isLoading={!!isLoading()}
          isWaiting={!!isInQueue()}
          isRunning={!!props.isRunning}
          isBusy={false}
          isDeleting={!!props.isDeleting}
          isInvalid={props.isInvalid}
          needsNewerVersion={needsNewerVersion()}
          failError={props.failError}
          onDismissError={props.onDismissError}
          percentage={props.percentage}
          subTasks={props.subTasks}
          downloaded={props.downloaded}
          totalDownload={props.totalDownload}
          isMultiSelected={props.isMultiSelected ?? false}
          showCheckbox={
            !!props.onToggleSelection && !isLoading() && !isInQueue()
          }
          onToggleSelection={props.onToggleSelection}
          onDragStart={props.onDragStart}
          isDragging={!!props.isDragging}
          isDragActive={!!props.isDragActive}
          canDrag={!isLoading() && !isInQueue() && !props.isDeleting}
          onClick={props.onClick}
          onHover={props.onHover}
          shouldSetViewTransition={props.shouldSetViewTransition}
          viewTransitionPrefix="instance-tile"
          onPlay={() => handlePlay()}
          holdToStopHint={t("instances:_trn_hold_to_stop")}
          isMenuOpen={isMenuOpen()}
          glowExtraClass={props.isNew ? "instance-tile-new" : undefined}
          isFavorite={props.instance.favorite}
          isNew={props.isNew}
          playButtonContent={
            <>
              <div
                data-testid="instance-play"
                class={`${props.isRunning ? "i-hugeicons:stop text-lightSlate-50" : "i-hugeicons:play gdl-on-primary"} h-5 w-5 shrink-0`}
              />
              <Show when={props.size >= 2}>
                <span
                  class="text-base font-semibold"
                  classList={{
                    "text-lightSlate-50": props.isRunning,
                    "gdl-on-primary": !props.isRunning
                  }}
                >
                  {props.isRunning ? "STOP" : "PLAY"}
                </span>
              </Show>
            </>
          }
          waitingText={<Trans key="instances:_trn_isInQueue" />}
          waitingDetail={
            queue.behind() &&
            t("instances:_trn_queue_after", {
              name: queue.behind(),
              interpolation: { escapeValue: false }
            })
          }
          onLeaveWaiting={queue.leave}
          leaveWaitingLabel={t("instances:_trn_leave_queue")}
          infoContent={
            <>
              <h4
                data-gdl="library.tile.name"
                class="m-0 text-left text-sm font-semibold text-white truncate"
                style={
                  props.shouldSetViewTransition
                    ? {
                        "view-transition-name": "instance-tile-title",
                        contain: "layout"
                      }
                    : {}
                }
              >
                {props.instance.name}
              </h4>
              <div
                data-gdl="library.tile.meta"
                class="flex items-center gap-2 text-xs text-white/70"
                style={
                  props.shouldSetViewTransition
                    ? {
                        "view-transition-name": "instance-tile-modloader",
                        contain: "layout"
                      }
                    : {}
                }
              >
                <Show when={props.modloader}>
                  <img
                    class="h-3 w-3"
                    src={getModloaderIcon(props.modloader!)}
                  />
                </Show>
                <span>{props.version}</span>
                <Show when={props.javaNeed}>
                  {(need) => (
                    <Tooltip>
                      <TooltipTrigger
                        type="button"
                        aria-label={t("java:_trn_a11y_wrong_java", {
                          name: props.instance.name
                        })}
                        class="-m-1 flex h-6 w-6 shrink-0 items-center justify-center rounded-md outline-none focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary-500"
                        // The fix is in the instance's settings. The tile
                        // must neither open the instance nor start a drag.
                        onPointerDown={(e: PointerEvent) => e.stopPropagation()}
                        onClick={(e: MouseEvent) => {
                          e.stopPropagation()
                          handleSettings()
                        }}
                      >
                        <div class="i-hugeicons:alert-02 h-4 w-4 text-yellow-500" />
                      </TooltipTrigger>
                      <TooltipContent>{need()}</TooltipContent>
                    </Tooltip>
                  )}
                </Show>
              </div>
            </>
          }
          additionalOverlays={
            <>
              <Show when={validInstance()?.modpack}>
                <div
                  data-gdl="library.tile.platform"
                  class="border-1 border-darkSlate-600 bg-darkSlate-900 z-3 absolute right-2 top-2 flex items-center justify-center rounded-lg border-solid p-2"
                  style={
                    props.shouldSetViewTransition
                      ? {
                          "view-transition-name": "instance-tile-modplatform"
                        }
                      : {}
                  }
                >
                  <PlatformLogo
                    class="h-4 w-4"
                    platform={
                      validInstance()?.modpack?.type === "modrinth"
                        ? "modrinth"
                        : "curseforge"
                    }
                  />
                </div>
              </Show>
              <Show when={props.isNew && !props.onToggleSelection}>
                <div
                  data-gdl="library.tile.new"
                  class="border-1 border-primary-400 bg-primary-500 z-3 absolute left-2 top-2 flex items-center justify-center rounded-lg border-solid px-2 py-0.5 text-xs font-bold text-white uppercase shadow-md"
                >
                  NEW
                </div>
              </Show>
            </>
          }
        />
      </ContextMenuTrigger>
    </ContextMenu>
  )
}

export default Tile
