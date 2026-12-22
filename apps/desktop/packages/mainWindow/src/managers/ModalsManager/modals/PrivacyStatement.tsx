import { rspc } from "@/utils/rspcClient"
import type { ModalProps } from ".."
import LegalDocument from "./LegalDocument"

export default function PrivacyStatement(props: ModalProps) {
  const body = rspc.createQuery(() => ({
    queryKey: ["settings.getPrivacyStatementBody"]
  }))

  return (
    <LegalDocument
      title={props.title}
      noHeader={props.noHeader}
      body={body.data}
      url="https://gdlauncher.com/privacy-statement/"
    />
  )
}
