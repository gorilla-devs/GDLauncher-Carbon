import {
  Button,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Spinner,
  toast
} from "@gd/ui"
import { ModalProps, useModal } from "../.."
import ModalLayout from "../../ModalLayout"
import { DialogFooter } from "../../DialogFooter"
import { TextLink } from "@/components/TextLink"
import { extractErrorDisplay, rspc } from "@/utils/rspcClient"
import {
  Show,
  createEffect,
  createSignal,
  createMemo,
  onCleanup
} from "solid-js"
import { Trans, useTransContext } from "@gd/i18n"
import { Modpack } from "@gd/core_module/bindings"
import { useGDNavigate } from "@/managers/NavigationManager"
import {
  changeVersionRefusalText,
  isChangeVersionCancelled,
  offeredVersion
} from "./changeVersionRefusal"

interface Props {
  instanceId: number
}

const ModPackVersionUpdate = (props: ModalProps) => {
  const data: () => Props = () => props.data
  const instanceId = () => data()?.instanceId
  const [t] = useTransContext()
  const [selectedVersion, setSelectedVersion] = createSignal<string | null>(
    null
  )
  const navigator = useGDNavigate()
  const modalContext = useModal()

  const instance = rspc.createQuery(() => ({
    queryKey: ["instance.getInstanceDetails", instanceId()]
  }))

  const changeModpackMutation = rspc.createMutation(() => ({
    mutationKey: ["instance.changeModpack"]
  }))

  const cancelCheckMutation = rspc.createMutation(() => ({
    mutationKey: ["instance.cancelModpackChangeCheck"]
  }))

  // `instance.getInstanceDetails` is invalidated constantly while a task runs,
  // returning fresh objects. Comparing the three fields keeps the Select from
  // rebuilding its rows under the user's cursor (as in DragContext.tsx).
  const modpackData = createMemo(
    () => {
      const modpack = instance.data?.modpack?.modpack
      if (!modpack) return null

      if (modpack.type === "curseforge") {
        return {
          platform: "curseforge" as const,
          projectId: modpack.value.project_id,
          fileId: modpack.value.file_id
        }
      } else {
        return {
          platform: "modrinth" as const,
          projectId: modpack.value.project_id,
          fileId: modpack.value.version_id
        }
      }
    },
    undefined,
    {
      equals: (prev, next) =>
        prev?.platform === next?.platform &&
        prev?.projectId === next?.projectId &&
        prev?.fileId === next?.fileId
    }
  )

  const currentPlatform = createMemo(() => modpackData()?.platform)

  // Initialize selected version once when modpack data loads
  createEffect(() => {
    const data = modpackData()
    if (data && !selectedVersion()) {
      setSelectedVersion(data.fileId?.toString() || "")
    }
  })

  const responseCF = rspc.createQuery(() => {
    const data = modpackData()
    return {
      queryKey: [
        "modplatforms.curseforge.getModFiles",
        {
          modId: data?.projectId as number,
          query: {
            pageSize: 300
          }
        }
      ],
      enabled: data?.platform === "curseforge"
    }
  })

  const responseModrinth = rspc.createQuery(() => {
    const data = modpackData()
    return {
      queryKey: [
        "modplatforms.modrinth.getProjectVersions",
        {
          project_id: data?.projectId.toString()!
        }
      ],
      enabled: data?.platform === "modrinth"
    }
  })

  const response = createMemo(() =>
    currentPlatform() === "curseforge" ? responseCF : responseModrinth
  )

  const versions = createMemo(() => {
    const data = modpackData()
    if (!data) return []

    if (data.platform === "curseforge") {
      return (
        responseCF.data?.data.map((file) => ({
          id: file.id.toString(),
          name: file.displayName,
          isCurrent: file.id === data.fileId
        })) || []
      )
    }

    return (
      responseModrinth.data?.map((file) => ({
        id: file.id.toString(),
        name: file.name,
        isCurrent: file.id === data.fileId
      })) || []
    )
  })

  const version = createMemo(() =>
    offeredVersion(selectedVersion(), versions())
  )

  const [updateError, setUpdateError] = createSignal<string | null>(null)
  // The first update of an imported pack downloads and checks its installed
  // version, which can take minutes; shown only when it is not instant.
  const [checking, setChecking] = createSignal(false)
  const [cancelling, setCancelling] = createSignal(false)

  // The modal cannot be dismissed during the request, but the app can close it.
  let closed = false
  onCleanup(() => {
    closed = true
  })

  const refusalText = (error: unknown) => {
    const refusal = changeVersionRefusalText(error)
    if (!refusal) return extractErrorDisplay(error)
    return "params" in refusal ? t(refusal.key, refusal.params) : t(refusal.key)
  }

  const cancel = () => {
    const id = instanceId()
    if (changeModpackMutation.isPending && id) {
      setCancelling(true)
      cancelCheckMutation.mutate(id)
    } else {
      modalContext?.closeModal()
    }
  }

  const handleUpdate = async () => {
    const selected = version()
    const data = modpackData()
    const id = instanceId()
    if (!selected || !data || !id) return

    setUpdateError(null)
    const checkingTimer = setTimeout(() => setChecking(true), 500)
    try {
      await changeModpackMutation.mutateAsync({
        instance: id,
        modpack: {
          type: data.platform,
          value:
            data.platform === "curseforge"
              ? {
                  project_id: data.projectId,
                  file_id: parseInt(selected)
                }
              : {
                  project_id: data.projectId.toString(),
                  version_id: selected
                }
        } as Modpack
      })
    } catch (e) {
      if (isChangeVersionCancelled(e)) {
        if (!closed) modalContext?.closeModal()
      } else if (closed) {
        toast.error(t("instances:_trn_change_version_failed"), {
          description: refusalText(e)
        })
      } else {
        setUpdateError(refusalText(e))
      }
      return
    } finally {
      clearTimeout(checkingTimer)
      setChecking(false)
      setCancelling(false)
    }

    if (closed) return
    modalContext?.closeModal()
    navigator.navigate("/library")
  }

  return (
    <ModalLayout
      noHeader={props.noHeader}
      title={props?.title}
      noPadding={true}
      preventClose={changeModpackMutation.isPending}
    >
      <div class="w-120 flex flex-col gap-4 p-4">
        <Show when={response().isLoading || instance.isLoading}>
          <Spinner />
        </Show>
        <Show when={!response().isLoading && !instance.isLoading}>
          <Select
            value={version()}
            disabled={changeModpackMutation.isPending}
            onChange={(value) => value && setSelectedVersion(value)}
            options={versions().map((v) => v.id)}
            placeholder={t("instances:_trn_change_version_pick")}
            disallowEmptySelection={true}
            itemComponent={(itemProps) => {
              // Read in the JSX: Kobalte calls this in a tracked scope, so a read
              // here would rebuild every row on refetch and close the open list.
              const version = () =>
                versions().find((v) => v.id === itemProps.item.rawValue)
              return (
                <SelectItem item={itemProps.item}>
                  <div
                    class="flex w-full justify-between"
                    data-testid="modpack-version-option"
                    data-version-id={itemProps.item.rawValue}
                  >
                    <span>{version()?.name}</span>
                    <Show when={version()?.isCurrent}>
                      <span class="text-green-500">
                        <Trans key="instances:_trn_version_current" />
                      </span>
                    </Show>
                  </div>
                </SelectItem>
              )
            }}
          >
            <SelectTrigger
              class="bg-darkSlate-800 w-full"
              data-testid="modpack-version-select"
            >
              <SelectValue<string>>
                {(state) => {
                  const selectedId = state.selectedOption()
                  const version = versions().find((v) => v.id === selectedId)
                  return (
                    <div class="flex w-full justify-between">
                      <span>{version?.name}</span>
                      <Show when={version?.isCurrent}>
                        <span class="text-green-500">
                          <Trans key="instances:_trn_version_current" />
                        </span>
                      </Show>
                    </div>
                  )
                }}
              </SelectValue>
            </SelectTrigger>
            <SelectContent />
          </Select>

          <Show when={versions().length > 0 && !version()}>
            <div
              data-testid="modpack-version-not-listed"
              class="text-sm text-lightSlate-600"
            >
              <Trans key="instances:_trn_change_version_not_listed" />
            </div>
          </Show>

          <Show when={versions().length === 0}>
            <div
              data-testid="modpack-version-none-listed"
              class="text-sm text-lightSlate-600"
            >
              <Trans key="instances:_trn_change_version_none_listed" />
            </div>
          </Show>

          <Show when={checking()}>
            <div
              data-testid="modpack-version-update-checking"
              class="text-sm text-lightSlate-600"
            >
              <Trans key="instances:_trn_change_version_checking" />
            </div>
          </Show>

          <Show when={updateError()}>
            <div
              data-testid="modpack-version-update-error"
              class="mt-2 rounded-lg border border-red-600/30 bg-red-900/20 p-3 text-sm text-red-300"
            >
              <div class="font-semibold">
                <Trans key="instances:_trn_change_version_failed" />
              </div>
              <div class="mt-1 max-h-40 overflow-y-auto break-words">
                {updateError()}
              </div>
            </div>
          </Show>

          <DialogFooter>
            <TextLink
              data-testid="modpack-version-update-cancel"
              disabled={cancelling()}
              onClick={cancel}
            >
              <Trans key="general:_trn_cancel" />
            </TextLink>
            <Button
              type="primary"
              data-testid="modpack-version-update-confirm"
              onClick={handleUpdate}
              loading={changeModpackMutation.isPending}
              disabled={!version()}
            >
              {t("instances:_trn_instance_modal_instance_update")}
            </Button>
          </DialogFooter>
        </Show>
      </div>
    </ModalLayout>
  )
}

export default ModPackVersionUpdate
