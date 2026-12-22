import { rspc } from "@/utils/rspcClient"
import type { ModalProps } from ".."
import LegalDocument from "./LegalDocument"

export default function TermsAndConditions(props: ModalProps) {
  const body = rspc.createQuery(() => ({
    queryKey: ["settings.getTermsOfServiceBody"]
  }))

  return (
    <LegalDocument
      title={props.title}
      noHeader={props.noHeader}
      body={body.data}
      url="https://gdlauncher.com/terms-of-service/"
    />
  )
}
