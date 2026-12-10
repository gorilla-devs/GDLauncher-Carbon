import { toast } from "@gd/ui"
import { i18n } from "@gd/i18n"

// ---------------------------------------------------------------------------
// A delete the Recycle Bin refused because the disk is full. The core sends
// each refusal with a token; "Delete for good" hands the tokens back and
// sends the same delete again, which then erases what they name. The
// "Deletion through Recycle Bin" setting stays as it is.
// ---------------------------------------------------------------------------

export const RECYCLE_BIN_FULL = "RECYCLE_BIN_FULL"

export interface FullBinRefusal {
  token: string
  name: string
}

interface CodedCause {
  code?: string | null
  data?: unknown
}

/** The full Recycle Bin refusals among `causes`, one per refused item. */
export function fullBinRefusals(causes: CodedCause[]): FullBinRefusal[] {
  return causes.flatMap((cause) => {
    if (cause.code !== RECYCLE_BIN_FULL) return []
    const data = (cause.data ?? {}) as Record<string, unknown>
    return typeof data.token === "string" && typeof data.name === "string"
      ? [{ token: data.token, name: data.name }]
      : []
  })
}

/** Says nothing was deleted because the disk is full, with one button that
 *  allows `refusals` to be erased (`allow`) and then sends the delete again
 *  (`deleteAgain`). */
export function offerDeleteForGood(
  refusals: FullBinRefusal[],
  allow: (tokens: string[]) => Promise<unknown>,
  deleteAgain: () => Promise<unknown>
) {
  if (refusals.length === 0) return
  const description =
    refusals.length === 1
      ? i18n.t("notifications:_trn_recycle_bin_full", {
          name: refusals[0].name,
          interpolation: { escapeValue: false }
        })
      : i18n.t("notifications:_trn_recycle_bin_full_items", {
          count: refusals.length
        })
  toast.error(i18n.t("notifications:_trn_nothing_deleted"), {
    description,
    duration: Infinity,
    action: {
      label: i18n.t("notifications:_trn_delete_for_good"),
      onClick: () => {
        allow(refusals.map((refusal) => refusal.token))
          .then(deleteAgain)
          .catch((error: unknown) =>
            console.error("Delete for good failed:", error)
          )
      }
    }
  })
}
