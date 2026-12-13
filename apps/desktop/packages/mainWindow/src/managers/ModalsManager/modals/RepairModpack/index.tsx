import {
  createEffect,
  createMemo,
  createSignal,
  For,
  Show,
  onCleanup,
  batch
} from "solid-js"
import { keepPreviousData } from "@tanstack/solid-query"
import { extractErrorDisplay, rspc } from "@/utils/rspcClient"
import {
  LOCAL_ERROR_TOAST,
  toastMutationError
} from "@/utils/mutationErrorToast"
import { ModalProps, useModal } from "../.."
import ModalLayout from "../../ModalLayout"
import { freezeSelection, reconcileSelections } from "./selections"
import ConfirmActions from "../../ConfirmActions"
import { Button, Checkbox, Spinner, toast } from "@gd/ui"
import { useTransContext, type TypedTFunction } from "@gd/i18n"
import { useLocation } from "@solidjs/router"
import { useGDNavigate } from "@/managers/NavigationManager"
import { formatBytes } from "@/utils/formatBytes"
import {
  CleanupSelection,
  FEUntrackedFile,
  FEOriginVerdict,
  FERepairReason
} from "@gd/core_module/bindings"

/**
 * Label for a `FERepairEntry.reason` in the file list. Labels follow what
 * `decide_repair` and `decide_dropped` do: user-modified files are kept.
 * `DisabledReplaceResumed` never comes from a repair preview but shares the enum.
 */
function repairReasonLabel(t: TypedTFunction, reason: FERepairReason): string {
  switch (reason) {
    case "PackUpdate":
      return t("instances:_trn_repair_reason_pack_update")
    case "Unchanged":
      return t("instances:_trn_repair_reason_unchanged")
    case "ModifiedByUser":
      return t("instances:_trn_repair_reason_modified_kept")
    case "DeletedByUser":
      return t("instances:_trn_repair_reason_deleted_kept")
    case "DisabledByUser":
      return t("instances:_trn_repair_reason_disabled_kept")
    case "InSaveFolder":
      return t("instances:_trn_repair_reason_save_kept")
    case "PackDropped":
      return t("instances:_trn_repair_reason_pack_dropped")
    case "DroppedButModified":
      return t("instances:_trn_repair_reason_dropped_modified_kept")
    case "PreservedExisting":
      return t("instances:_trn_repair_reason_preserved")
    case "RepairOverwrote":
      return t("instances:_trn_repair_reason_overwrote")
    case "RepairRestored":
      return t("instances:_trn_repair_reason_restored")
    case "ReEnabled":
      return t("instances:_trn_repair_reason_reenabled")
    case "CaseAliasedByTarget":
      return t("instances:_trn_repair_reason_case_aliased")
    case "DisabledReplaceResumed":
      return t("instances:_trn_repair_reason_disabled_replace_resumed")
    default:
      return reason
  }
}

/** Null before a check ran for this path (unlike the `"Unknown"` verdict). */
function originVerdictText(
  t: TypedTFunction,
  verdict: FEOriginVerdict | null
): string | null {
  if (verdict === null) return null
  if (verdict === "CurrentVersion") {
    return t("instances:_trn_repair_origin_current")
  }
  if (verdict === "Incomplete") {
    return t("instances:_trn_repair_origin_incomplete")
  }
  if (verdict === "Unknown") {
    return t("instances:_trn_repair_origin_unknown")
  }
  // Rendered as text, so the version name is not escaped.
  return t("instances:_trn_repair_origin_shipped_in", {
    version: verdict.ShippedIn.version_name,
    interpolation: { escapeValue: false }
  })
}

const sectionAction =
  "text-primary-300 hover:text-primary-200 focus-visible:outline-primary-500 inline-flex min-h-6 max-w-full cursor-pointer items-center gap-1.5 rounded border-0 bg-transparent p-0 text-left text-xs font-medium hover:underline focus-visible:outline disabled:cursor-wait disabled:opacity-70"

const RepairModpack = (props: ModalProps) => {
  const [t] = useTransContext()
  const modalsContext = useModal()
  const location = useLocation()
  const navigate = useGDNavigate()

  const isServer = () => !!props.data?.isServer
  const instanceId = () => props.data?.id as number

  const [reEnable, setReEnable] = createSignal(false)
  const [ticked, setTicked] = createSignal<Map<string, CleanupSelection>>(
    new Map(),
    {
      equals: false
    }
  )
  const [expanded, setExpanded] = createSignal(false)
  const [originTaskId, setOriginTaskId] = createSignal<number | null>(null)
  const [originStarting, setOriginStarting] = createSignal(false)
  const [originError, setOriginError] = createSignal<string>()
  let generation = 0
  let live = true
  let owner = instanceId()
  let originRequest: { instance: number; generation: number } | undefined
  let failedOrigin:
    | { id: number; instance: number; generation: number }
    | undefined
  const rpc = rspc.useContext()
  const currentOrigin = () =>
    live &&
    originRequest?.generation === generation &&
    originRequest.instance === instanceId()
  createEffect(() => {
    const current = instanceId()
    if (current === owner) return
    owner = current
    ++generation
    originRequest = undefined
    failedOrigin = undefined
    batch(() => {
      setOriginTaskId(null)
      setOriginStarting(false)
      setOriginError(undefined)
    })
  })
  onCleanup(() => {
    live = false
    ++generation
  })

  const toggleTicked = (file: FEUntrackedFile) => {
    const path = file.path
    setTicked((prev) => {
      const next = new Map(prev)
      if (next.has(path)) {
        next.delete(path)
      } else {
        if (file.selection) next.set(path, freezeSelection(file.selection))
      }
      return next
    })
  }

  // Leave the detail page of the instance being repaired: it reinstalls and
  // would only show a loading state until the task ends.
  const navigateAwayIfInsideDetail = () => {
    const pathname = location.pathname
    const id = props.data?.id
    if (id == null) return
    const prefix = isServer() ? `/library/server/${id}` : `/library/${id}`
    if (pathname === prefix || pathname.startsWith(`${prefix}/`)) {
      navigate.navigate(isServer() ? "/library?mode=servers" : "/library")
    }
  }

  // An unfinished install or update never blocks Repair: Confirm discards it
  // (kept as `.setup-cancelled-*`), but only the setup this status showed.
  const pendingSetup = rspc.createQuery(() => ({
    queryKey: ["instance.getPendingSetup", instanceId()],
    enabled: !isServer(),
    refetchInterval: 2000
  }))
  const pending = () => !isServer() && !!pendingSetup.data?.pending
  // Installing, running or deleting: the core refuses Repair until it stops.
  const busy = () => !isServer() && !!pendingSetup.data?.busy
  const installing = () => pending() && busy()
  // The setup may have changed installed files, so no preview is possible.
  const previewWithheld = () =>
    !isServer() && !!pendingSetup.data?.preview_withheld
  const cancelPending = rspc.createMutation(() => ({
    mutationKey: ["instance.cancelPendingSetup"],
    onSuccess: () => {
      toast.success(t("instances:_trn_repair_pending_cancelled"))
      modalsContext?.closeModal()
    },
    meta: LOCAL_ERROR_TOAST,
    onError: (error) => {
      toastMutationError(
        t("instances:_trn_repair_pending_cancel_failed"),
        error
      )
      void pendingSetup.refetch()
    }
  }))
  // Play's preparation (with a deep check), without launching.
  const resumeSetup = rspc.createMutation(() => ({
    mutationKey: ["instance.prepareInstance"],
    onSuccess: () => {
      toast.success(t("instances:_trn_repair_pending_resumed"))
      modalsContext?.closeModal()
    },
    meta: LOCAL_ERROR_TOAST,
    onError: (error) => {
      toastMutationError(
        t("instances:_trn_repair_pending_resume_failed"),
        error
      )
      void pendingSetup.refetch()
    }
  }))

  // One response holds both `re_enable_disabled` variants, so the checkbox
  // only switches between them.
  const preview = rspc.createQuery(() => ({
    queryKey: ["instance.getRepairPreview", { instance: instanceId() }],
    enabled:
      !isServer() &&
      pendingSetup.isSuccess &&
      !pendingSetup.data?.preview_withheld &&
      !installing(),
    // Keep the old response visible during refetches (e.g. after an origin check).
    placeholderData: keepPreviousData
  }))

  // The part of the preview that depends on the re-enable checkbox.
  const selectedVariant = createMemo(() =>
    reEnable() ? preview.data?.with_re_enable : preview.data?.without_re_enable
  )

  // Only Modrinth packs can be origin-checked. The modal payload carries no
  // platform, so read it from the instance details.
  const instanceDetails = rspc.createQuery(() => ({
    queryKey: ["instance.getInstanceDetails", instanceId()],
    enabled: !isServer()
  }))
  const isModrinthPack = createMemo(
    () => instanceDetails.data?.modpack?.modpack.type === "modrinth"
  )
  // Names the version Repair installs when it is the configured one.
  const modpackInfo = rspc.createQuery(() => ({
    queryKey: ["instance.getModpackInfo", instanceId()],
    enabled: pending()
  }))
  // Set when Repair installs the version an interrupted change was installing.
  const repairTarget = createMemo(() => {
    const version = pendingSetup.data?.repair_version ?? null
    const pack = instanceDetails.data?.modpack?.modpack
    if (!pending() || version === null || !pack) return null
    if (pack.type === "modrinth") {
      return version === pack.value.version_id
        ? null
        : { type: "modrinth" as const, version }
    }
    const fileId = Number(version)
    if (version === String(pack.value.file_id)) return null
    return {
      type: "curseforge" as const,
      modId: pack.value.project_id,
      fileId:
        /^[1-9]\d*$/.test(version) && Number.isSafeInteger(fileId) ? fileId : 0
    }
  })
  const modrinthTarget = rspc.createQuery(() => {
    const target = repairTarget()
    return {
      queryKey: [
        "modplatforms.modrinth.getVersion",
        target?.type === "modrinth" ? target.version : ""
      ],
      enabled: target?.type === "modrinth"
    }
  })
  const curseforgeTarget = rspc.createQuery(() => {
    const target = repairTarget()
    const file =
      target?.type === "curseforge"
        ? { modId: target.modId, fileId: target.fileId }
        : { modId: 0, fileId: 0 }
    return {
      queryKey: ["modplatforms.curseforge.getModFile", file],
      enabled: target?.type === "curseforge" && target.fileId > 0
    }
  })
  // Never a raw platform id: without a name, a sentence without one is shown.
  const repairVersionName = (): string | undefined => {
    const target = repairTarget()
    if (target === null) return modpackInfo.data?.version_name || undefined
    if (target.type === "modrinth") {
      const version = modrinthTarget.data
      return version?.id === target.version
        ? version.version_number || undefined
        : undefined
    }
    const file = curseforgeTarget.data?.data
    return file?.id === target.fileId
      ? file.displayName || undefined
      : undefined
  }
  // Rendered as text, so names like "Farmer's Pack 1.2/Forge" are not escaped.
  const pendingText = () => {
    const version = repairVersionName()
    const other = repairTarget() !== null
    const options = { version, interpolation: { escapeValue: false } }
    if (!previewWithheld()) {
      return version
        ? t("instances:_trn_repair_pending_discard", options)
        : t("instances:_trn_repair_pending_discard_unnamed")
    }
    if (other) {
      return version
        ? t("instances:_trn_repair_pending_withheld_target", options)
        : t("instances:_trn_repair_pending_withheld_target_unnamed")
    }
    return version
      ? t("instances:_trn_repair_pending_withheld", options)
      : t("instances:_trn_repair_pending_withheld_unnamed")
  }

  const checkOriginMutation = rspc.createMutation(() => ({
    mutationKey: ["instance.checkPackOrigin"]
  }))
  const originTask = rspc.createQuery(() => ({
    queryKey: ["vtask.getTaskOutcome", originTaskId()],
    enabled: originTaskId() !== null
  }))
  createEffect(() => {
    const id = originTaskId()
    if (id === null || !currentOrigin() || originTask.isPlaceholderData) return
    const outcome = originTask.data
    if (outcome?.type === "Failed") {
      const progress = outcome.value.progress
      failedOrigin = { id, instance: instanceId(), generation }
      batch(() => {
        setOriginTaskId(null)
        setOriginError(
          progress.type === "Failed"
            ? progress.value.cause.find((cause) => cause.display.trim())
                ?.display || t("instances:_trn_repair_origin_failed")
            : t("instances:_trn_repair_origin_failed")
        )
      })
    } else if (outcome?.type === "Succeeded") {
      setOriginTaskId(null)
      void rpc.queryClient.invalidateQueries({
        queryKey: ["instance.getRepairPreview", { instance: instanceId() }]
      })
    } else if (outcome?.type === "Dismissed") {
      batch(() => {
        setOriginTaskId(null)
        setOriginError(t("instances:_trn_repair_origin_unavailable"))
      })
    } else if (outcome?.type === "Unavailable") {
      setOriginError(t("instances:_trn_repair_origin_unavailable"))
    }
  })
  const checkOrigin = async () => {
    if (
      !live ||
      originStarting() ||
      originTaskId() !== null ||
      !isModrinthPack()
    )
      return
    const request = { instance: instanceId(), generation }
    originRequest = request
    setOriginStarting(true)
    try {
      const previous = failedOrigin
      if (previous) {
        await rpc.client.mutation(["vtask.dismissTask", previous.id])
        if (!currentOrigin() || originRequest !== request) return
        failedOrigin = undefined
      }
      if (!currentOrigin() || originRequest !== request) return
      setOriginError(undefined)
      const task = await checkOriginMutation.mutateAsync(request.instance)
      if (!currentOrigin() || originRequest !== request) return
      batch(() => {
        setOriginStarting(false)
        setOriginTaskId(task)
      })
    } catch (error) {
      if (!currentOrigin() || originRequest !== request) return
      setOriginStarting(false)
      setOriginError(
        extractErrorDisplay(error).trim() ||
          t("instances:_trn_repair_origin_failed")
      )
    }
  }
  const checkingOrigin = () => originStarting() || originTaskId() !== null

  // A refetch keeps the last status, but the core rejects a stale
  // `expected_pending`, so it cannot be used to repair.
  const setupReady = () =>
    pendingSetup.isSuccess &&
    !pendingSetup.isError &&
    !pendingSetup.isPlaceholderData &&
    !!pendingSetup.data
  const previewReady = () =>
    previewWithheld() ||
    (preview.isSuccess &&
      !preview.isLoading &&
      !preview.isFetching &&
      !preview.isError &&
      !preview.isPlaceholderData &&
      !!preview.data)
  const canConfirm = () =>
    isServer() ||
    (setupReady() &&
      !busy() &&
      previewReady() &&
      !cancelPending.isPending &&
      !resumeSetup.isPending)
  const retryPreview = async () => {
    const instance = instanceId()
    try {
      await pendingSetup.refetch()
      if (
        live &&
        instance === instanceId() &&
        setupReady() &&
        !previewWithheld() &&
        !installing()
      )
        await preview.refetch()
    } catch {
      // The query shows the error and keeps Confirm blocked.
    }
  }

  const counts = () => selectedVariant()?.counts
  const countRows = createMemo(() => {
    const c = counts()
    return (
      [
        [
          "instances:_trn_repair_counts_modified",
          c?.restore_modified ?? 0,
          "i-hugeicons:pencil-edit-01 text-yellow-400"
        ],
        [
          "instances:_trn_repair_counts_deleted",
          c?.restore_deleted ?? 0,
          "i-hugeicons:download-02 text-primary-400"
        ],
        [
          "instances:_trn_repair_counts_removed",
          c?.stale_dropped ?? 0,
          "i-hugeicons:delete-02 text-yellow-400"
        ],
        [
          "instances:_trn_repair_counts_disabled_kept",
          c?.disabled_kept ?? 0,
          "i-hugeicons:pause text-lightSlate-400"
        ],
        [
          "instances:_trn_repair_counts_re_enabled",
          c?.re_enabled ?? 0,
          "i-hugeicons:refresh text-primary-400"
        ]
      ] as const
    ).filter(([, count]) => count > 0)
  })
  const canReEnable = () =>
    reEnable() || (preview.data?.with_re_enable.counts.re_enabled ?? 0) > 0
  const hasEntries = () => (selectedVariant()?.entries.length ?? 0) > 0
  const hasAdvanced = () =>
    canReEnable() ||
    hasEntries() ||
    preview.data?.duplicates.length ||
    preview.data?.untracked.length

  // Paths an origin check proved some published pack version shipped, and
  // that the core would delete.
  const provenPaths = createMemo(() =>
    (preview.data?.untracked ?? [])
      .filter(
        (file) =>
          file.deletable &&
          file.selection?.proven &&
          file.origin !== null &&
          typeof file.origin === "object" &&
          "ShippedIn" in file.origin
      )
      .map((file) => file.selection!)
  )

  createEffect(() => {
    const rows = preview.data?.untracked ?? []
    setTicked((previous) => reconcileSelections(previous, rows))
  })

  const repairInstanceMutation = rspc.createMutation(() => ({
    mutationKey: ["instance.repairModpack"],
    onSuccess: () => {
      toast.success(t("instances:_trn_repair_started"))
    },
    meta: LOCAL_ERROR_TOAST,
    onError: (error) => {
      toastMutationError(t("instances:_trn_repair_failed"), error)
    }
  }))

  const repairServerMutation = rspc.createMutation(() => ({
    mutationKey: ["server.reinstallServer"],
    onSuccess: () => {
      toast.success(t("instances:_trn_repair_started"))
    },
    meta: LOCAL_ERROR_TOAST,
    onError: (error) => {
      toastMutationError(t("instances:_trn_repair_failed"), error)
    }
  }))

  return (
    <ModalLayout
      noHeader={props.noHeader}
      title={
        props.data?.name
          ? t("instances:_trn_repair_question", {
              name: props.data.name,
              interpolation: { escapeValue: false }
            })
          : props.title
      }
      width="w-115"
      height="h-auto"
      compact
      noPadding
      scrollable="flex flex-col overflow-hidden"
    >
      <div
        class="repair-content min-h-0 overflow-y-auto px-5 pb-4 pt-1"
        data-testid="repair-content"
      >
        <div class="flex flex-col gap-4">
          <Show when={isServer()}>
            <div class="text-lightSlate-300 flex flex-col gap-2 text-sm leading-relaxed">
              <p class="m-0">{t("instances:_trn_repair_intro_server")}</p>
              <p class="text-lightSlate-50 m-0">
                {t("instances:_trn_repair_replaced_server")}
              </p>
              <p class="m-0">{t("instances:_trn_repair_kept_server")}</p>
            </div>
          </Show>
          <Show when={!isServer() && (previewWithheld() || installing())}>
            <p class="text-lightSlate-300 m-0 text-sm leading-relaxed">
              {t("instances:_trn_repair_intro_instance")}{" "}
              {t("instances:_trn_repair_replaced_instance_withheld")}{" "}
              {t(
                installing()
                  ? "instances:_trn_repair_kept_instance_busy"
                  : "instances:_trn_repair_kept_instance_withheld"
              )}
            </p>
          </Show>

          <Show when={pending()}>
            <div class="flex flex-col gap-3" data-testid="repair-pending-setup">
              <p class="text-lightSlate-50 m-0 font-bold">
                {t(
                  busy()
                    ? "instances:_trn_repair_pending_busy_title"
                    : "instances:_trn_repair_pending_title"
                )}
              </p>
              <p class="text-lightSlate-300 m-0 text-sm leading-relaxed">
                {busy()
                  ? t("instances:_trn_repair_pending_busy")
                  : pendingText()}
              </p>
              <Show
                when={
                  !busy() &&
                  (pendingSetup.data?.can_resume ||
                    pendingSetup.data?.can_cancel)
                }
              >
                <p class="text-lightSlate-300 m-0 text-sm leading-relaxed">
                  {t(
                    pendingSetup.data?.can_cancel
                      ? "instances:_trn_repair_pending_alternatives"
                      : "instances:_trn_repair_pending_resume_hint"
                  )}
                </p>
                <div class="flex flex-wrap gap-2">
                  <Show when={pendingSetup.data?.can_resume}>
                    <Button
                      type="secondary"
                      data-testid="repair-resume-setup"
                      disabled={
                        resumeSetup.isPending || cancelPending.isPending
                      }
                      loading={resumeSetup.isPending}
                      onClick={() => {
                        if (!pendingSetup.data?.can_resume) return
                        resumeSetup.mutate(instanceId())
                      }}
                    >
                      {t("instances:_trn_repair_pending_resume")}
                    </Button>
                  </Show>
                  <Show when={pendingSetup.data?.can_cancel}>
                    <Button
                      type="secondary"
                      data-testid="repair-cancel-pending"
                      disabled={
                        cancelPending.isPending || resumeSetup.isPending
                      }
                      loading={cancelPending.isPending}
                      onClick={() => {
                        const operation = pendingSetup.data?.operation
                        if (operation && pendingSetup.data?.can_cancel) {
                          cancelPending.mutate({
                            instance: instanceId(),
                            expected_operation: operation
                          })
                        }
                      }}
                    >
                      {t("instances:_trn_repair_pending_cancel")}
                    </Button>
                  </Show>
                </div>
              </Show>
            </div>
          </Show>
          <Show when={!isServer() && pendingSetup.isError}>
            <p class="m-0 text-red-400">
              {t("instances:_trn_repair_pending_status_failed")}
            </p>
            <Button onClick={retryPreview}>{t("general:_trn_retry")}</Button>
          </Show>
          <Show
            when={
              !isServer() &&
              pendingSetup.isSuccess &&
              !previewWithheld() &&
              !installing()
            }
          >
            <div class="flex flex-col gap-4">
              <Show
                when={!preview.isLoading}
                fallback={
                  <div class="flex items-center justify-center py-6">
                    <Spinner />
                  </div>
                }
              >
                <Show when={preview.data}>
                  <div
                    class="text-lightSlate-100 flex flex-col gap-3 text-sm transition-opacity"
                    classList={{ "opacity-60": preview.isFetching }}
                    data-testid="repair-preview-counts"
                  >
                    <For
                      each={countRows()}
                      fallback={
                        <Show
                          when={counts()?.unchanged}
                          fallback={
                            <span>
                              {t("instances:_trn_repair_intro_instance")}
                            </span>
                          }
                        >
                          {(count) => (
                            <span>
                              {t("instances:_trn_repair_counts_unchanged", {
                                count: count()
                              })}
                            </span>
                          )}
                        </Show>
                      }
                    >
                      {([key, count, icon]) => (
                        <div class="flex items-center gap-3">
                          <span
                            aria-hidden="true"
                            class={`${icon} h-4 w-4 shrink-0`}
                          />
                          {t(key, { count })}
                        </div>
                      )}
                    </For>
                    <div class="text-lightSlate-300 flex items-center gap-3">
                      <span
                        aria-hidden="true"
                        class="i-hugeicons:checkmark-circle-02 h-4 w-4 shrink-0 text-green-400"
                      />
                      {t("instances:_trn_repair_kept_instance")}
                    </div>
                  </div>
                </Show>

                <Show when={preview.data?.has_packinfo === false}>
                  <p class="text-lightSlate-300 m-0 text-sm leading-relaxed">
                    {t("instances:_trn_repair_no_record")}
                  </p>
                </Show>

                <Show when={preview.isError}>
                  <p class="m-0 text-red-400">
                    {t("instances:_trn_repair_preview_failed")}
                  </p>
                  <Button onClick={retryPreview}>
                    {t("general:_trn_retry")}
                  </Button>
                </Show>
                <Show when={originError()}>
                  {(message) => <p class="m-0 text-red-400">{message()}</p>}
                </Show>
                <Show
                  when={
                    originTaskId() !== null &&
                    (originTask.isError ||
                      originTask.data?.type === "Unavailable")
                  }
                >
                  <p class="m-0 text-red-400">
                    {t("instances:_trn_repair_origin_read_failed")}
                  </p>
                  <Button
                    data-testid="repair-origin-refresh"
                    onClick={async () => {
                      if (!currentOrigin() || originTaskId() === null) return
                      try {
                        await originTask.refetch()
                      } catch {
                        /* The attempt is still running. */
                      }
                    }}
                  >
                    {t("general:_trn_retry")}
                  </Button>
                </Show>
                <Show when={hasAdvanced()}>
                  <details class="group" data-testid="repair-advanced">
                    <summary class="text-lightSlate-300 hover:text-lightSlate-50 focus-visible:outline-primary-500 flex cursor-pointer list-none items-center gap-2 rounded py-1 text-sm font-medium focus-visible:outline">
                      <span
                        aria-hidden="true"
                        class="i-hugeicons:arrow-down-01 h-4 w-4 shrink-0 -rotate-90 group-open:rotate-0"
                      />
                      {t("instances:_trn_repair_advanced")}
                    </summary>
                    <div class="bg-darkSlate-800 divide-darkSlate-600 mt-2 divide-y divide-solid rounded-lg px-4">
                      <Show when={hasEntries() || canReEnable()}>
                        <section class="flex flex-col gap-2 py-3">
                          <div>
                            <div class="flex flex-wrap items-center justify-between gap-x-3">
                              <h3 class="text-lightSlate-50 m-0 text-sm font-bold">
                                {t("instances:_trn_repair_pack_files")}
                              </h3>
                              <Show when={hasEntries()}>
                                <button
                                  type="button"
                                  class={sectionAction}
                                  data-testid="repair-preview-expand"
                                  aria-expanded={expanded()}
                                  onClick={() => setExpanded((e) => !e)}
                                >
                                  {expanded()
                                    ? t("instances:_trn_repair_hide_details")
                                    : t("instances:_trn_repair_show_details")}
                                </button>
                              </Show>
                            </div>
                            <Show
                              when={countRows().length && counts()?.unchanged}
                            >
                              {(count) => (
                                <p class="text-lightSlate-300 m-0 text-xs">
                                  {t("instances:_trn_repair_counts_unchanged", {
                                    count: count()
                                  })}
                                </p>
                              )}
                            </Show>
                          </div>
                          <Show when={canReEnable()}>
                            <Checkbox
                              checked={reEnable()}
                              onChange={(checked) => setReEnable(checked)}
                            >
                              <span
                                class="text-lightSlate-300 text-sm"
                                data-testid="repair-reenable-checkbox"
                              >
                                {t("instances:_trn_repair_reenable_label")}
                              </span>
                            </Checkbox>
                          </Show>

                          <Show when={expanded()}>
                            <div class="bg-darkSlate-900 flex max-h-60 flex-col gap-1 overflow-y-auto rounded-md p-2">
                              <For each={selectedVariant()?.entries}>
                                {(entry) => (
                                  <div
                                    class="text-lightSlate-300 grid shrink-0 grid-cols-[minmax(0,1fr)_minmax(0,35%)] items-start gap-3 py-1 text-xs"
                                    data-testid="repair-preview-entry"
                                  >
                                    <span class="min-w-0" title={entry.path}>
                                      {entry.path}
                                    </span>
                                    <span class="text-lightSlate-400 text-right">
                                      {repairReasonLabel(t, entry.reason)}
                                    </span>
                                  </div>
                                )}
                              </For>
                            </div>
                          </Show>
                        </section>
                      </Show>

                      <Show when={(preview.data?.duplicates.length ?? 0) > 0}>
                        <section class="flex flex-col gap-2 py-3">
                          <h3 class="text-lightSlate-50 m-0 text-sm font-bold">
                            {t("instances:_trn_repair_duplicates_title")}
                          </h3>
                          <For each={preview.data?.duplicates}>
                            {(group) => (
                              <div class="bg-darkSlate-900 flex flex-col gap-1 rounded-md p-2">
                                <span class="text-lightSlate-100 text-xs font-bold">
                                  {group.modid}
                                </span>
                                <For each={group.files}>
                                  {(side) => (
                                    <div class="text-lightSlate-300 grid shrink-0 grid-cols-[minmax(0,1fr)_minmax(0,35%)] items-start gap-3 py-1 text-xs">
                                      <span class="min-w-0" title={side.path}>
                                        {side.path}
                                      </span>
                                      <span class="text-lightSlate-400 text-right">
                                        {side.pack_owned
                                          ? t(
                                              "instances:_trn_repair_duplicate_pack_owned"
                                            )
                                          : t(
                                              "instances:_trn_repair_duplicate_untracked"
                                            )}
                                      </span>
                                    </div>
                                  )}
                                </For>
                              </div>
                            )}
                          </For>
                        </section>
                      </Show>
                      <Show when={(preview.data?.untracked.length ?? 0) > 0}>
                        <section class="flex flex-col gap-2 py-3">
                          <div>
                            <div class="flex flex-wrap items-center justify-between gap-x-3">
                              <h3 class="text-lightSlate-50 m-0 text-sm font-bold">
                                {t("instances:_trn_repair_untracked_title")}
                              </h3>
                              <Show when={isModrinthPack()}>
                                <button
                                  type="button"
                                  class={sectionAction}
                                  data-testid="repair-check-origin"
                                  disabled={checkingOrigin()}
                                  aria-busy={checkingOrigin()}
                                  onClick={checkOrigin}
                                >
                                  <Show
                                    when={checkingOrigin()}
                                    fallback={
                                      <div class="i-hugeicons:search-01 shrink-0" />
                                    }
                                  >
                                    <Spinner class="h-4 w-4 shrink-0" />
                                  </Show>
                                  {t("instances:_trn_repair_check_origin")}
                                </button>
                              </Show>
                            </div>
                            <p class="text-lightSlate-300 m-0 text-xs">
                              {t("instances:_trn_repair_untracked_hint")}
                            </p>
                          </div>
                          <Show when={provenPaths().length > 0}>
                            <button
                              type="button"
                              class={sectionAction}
                              data-testid="repair-select-proven"
                              onClick={() =>
                                setTicked(
                                  new Map(
                                    provenPaths().map((selection) => [
                                      selection.path,
                                      freezeSelection(selection)
                                    ])
                                  )
                                )
                              }
                            >
                              <div class="i-hugeicons:checkmark-circle-02" />
                              {t("instances:_trn_repair_select_proven")}
                            </button>
                          </Show>
                          <div class="flex flex-col">
                            <For each={preview.data?.untracked}>
                              {(file) => (
                                <div
                                  class="flex items-start gap-2.5 py-1.5"
                                  data-testid="repair-untracked-row"
                                >
                                  <div class="flex h-5 w-5 shrink-0 items-center justify-center">
                                    <Show
                                      when={
                                        file.deletable &&
                                        file.selection !== null &&
                                        file.origin !== "CurrentVersion"
                                      }
                                    >
                                      <div data-testid="repair-untracked-checkbox">
                                        <Checkbox
                                          ariaLabel={file.path}
                                          checked={ticked().has(file.path)}
                                          onChange={() => toggleTicked(file)}
                                        />
                                      </div>
                                    </Show>
                                  </div>
                                  <div class="flex min-w-0 flex-1 flex-col gap-0.5">
                                    <span
                                      class="text-lightSlate-100 min-w-0 text-sm"
                                      title={file.path}
                                    >
                                      {file.path}
                                    </span>
                                    <span class="text-lightSlate-400 flex flex-wrap items-center gap-x-2 text-xs">
                                      <Show
                                        when={file.label === "DisabledPackFile"}
                                      >
                                        <span>
                                          {t(
                                            "instances:_trn_repair_untracked_disabled_pack_file"
                                          )}
                                        </span>
                                      </Show>
                                      <Show
                                        when={originVerdictText(t, file.origin)}
                                      >
                                        {(text) => <span>{text()}</span>}
                                      </Show>
                                    </span>
                                  </div>
                                  <span class="text-lightSlate-400 shrink-0 text-xs tabular-nums leading-5">
                                    {formatBytes(file.size)}
                                  </span>
                                </div>
                              )}
                            </For>
                          </div>
                        </section>
                      </Show>
                    </div>
                  </details>
                </Show>
              </Show>
            </div>
          </Show>

          <Show when={busy() && !pending()}>
            <p
              class="text-lightSlate-300 m-0 text-sm leading-relaxed"
              data-testid="repair-busy"
            >
              {t("instances:_trn_repair_busy")}
            </p>
          </Show>
        </div>
      </div>
      <div class="border-darkSlate-600 shrink-0 border-0 border-t border-solid px-5 py-4">
        <Show when={!isServer() && !previewWithheld() && ticked().size > 0}>
          <div
            role="status"
            class="mb-3 text-sm text-yellow-400"
            data-testid="repair-removals"
          >
            {t("instances:_trn_repair_removals", { count: ticked().size })}
          </div>
        </Show>
        <ConfirmActions
          busy={false}
          confirmTestId="repair-modpack-confirm"
          disabled={!canConfirm()}
          onCancel={() => modalsContext?.closeModal()}
          onConfirm={() => {
            if (!canConfirm()) return
            const status = pendingSetup.data
            if (!isServer() && !status) return
            modalsContext?.closeModal()
            navigateAwayIfInsideDetail()
            if (isServer()) {
              repairServerMutation.mutate(props?.data?.id)
            } else if (status) {
              const withheld = status.preview_withheld
              repairInstanceMutation.mutate({
                instance: instanceId(),
                cleanup_paths: [],
                cleanup_selections: withheld ? [] : [...ticked().values()],
                re_enable_disabled: withheld ? false : reEnable(),
                expected_pending: status.discard_token ?? null
              })
            }
          }}
        >
          <div class="i-hugeicons:refresh" />
          {t(
            pending() && !busy()
              ? "instances:_trn_repair_confirm_discard"
              : "instances:_trn_repair_confirm"
          )}
        </ConfirmActions>
      </div>
    </ModalLayout>
  )
}

export default RepairModpack
