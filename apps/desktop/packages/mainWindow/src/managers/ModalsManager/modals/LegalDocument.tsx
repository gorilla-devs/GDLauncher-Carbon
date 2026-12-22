/* eslint-disable solid/no-innerhtml */
import "./LegalDocument.css"
import sanitizeHtml from "sanitize-html"
import { Suspense } from "solid-js"
import type { ModalProps } from ".."
import ModalLayout from "../ModalLayout"

interface Props extends ModalProps {
  body: string | undefined
  url: string
}

// Markdown uses separate ordered lists for numbered sections.
const allowedAttributes = {
  ...sanitizeHtml.defaults.allowedAttributes,
  ol: ["start"]
}

export default function LegalDocument(props: Props) {
  return (
    <ModalLayout noHeader={props.noHeader} title={props.title}>
      <div class="flex h-130 w-190 max-w-full flex-col overflow-hidden">
        <Suspense>
          <div
            tabindex="0"
            role="region"
            aria-label={props.title}
            class="legal-document min-h-0 flex-1 overflow-y-auto outline-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary-500"
            innerHTML={
              props.body
                ? sanitizeHtml(props.body, { allowedAttributes })
                : undefined
            }
          />
        </Suspense>
        <div class="mt-auto flex shrink-0 justify-end border-t border-solid border-darkSlate-500 pt-3">
          <a
            href={props.url}
            class="inline-flex items-center gap-2 break-all text-sm text-primary-50 hover:underline focus-visible:outline-primary-50"
            onClick={(event) => {
              event.preventDefault()
              window.openExternalLink(props.url)
            }}
          >
            {props.url}
            <span
              class="i-hugeicons:link-square-02 shrink-0"
              aria-hidden="true"
            />
          </a>
        </div>
      </div>
    </ModalLayout>
  )
}
