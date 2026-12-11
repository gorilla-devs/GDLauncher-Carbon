import { Show } from "solid-js"
import { useTransContext } from "@gd/i18n"
import { rspc } from "@/utils/rspcClient"
import { useModal } from "@/managers/ModalsManager"
import { TextLink } from "@/components/TextLink"

/** The way back to the files the last modpack update kept, once the notice
 * that offered them is closed or GDLauncher restarted. Shown only while the
 * pack's copy of one of them still waits to be taken. */
const KeptFiles = (props: {
  instanceId: number
  instanceName?: string
  /** The installed modpack version, which ships the other copies. */
  version?: string
}) => {
  const [t] = useTransContext()
  const modals = useModal()
  const kept = rspc.createQuery(() => ({
    queryKey: ["instance.getKeptPackFiles", props.instanceId]
  }))
  return (
    <Show when={kept.data?.length ? kept.data : undefined}>
      {(files) => (
        <p class="text-lightSlate-600 m-0 text-sm">
          {props.version
            ? t("notifications:_trn_pack_files_kept_in_version", {
                count: files().length,
                version: props.version,
                interpolation: { escapeValue: false }
              })
            : t("notifications:_trn_pack_files_kept", {
                count: files().length
              })}{" "}
          <TextLink
            tone="muted"
            data-testid="instance-settings-kept-files"
            onClick={() =>
              modals?.openModal(
                { name: "keptPackFiles" },
                {
                  id: props.instanceId,
                  name: props.instanceName,
                  files: files()
                }
              )
            }
          >
            {t("notifications:_trn_pack_files_kept_review")}
          </TextLink>
        </p>
      )}
    </Show>
  )
}

export default KeptFiles
