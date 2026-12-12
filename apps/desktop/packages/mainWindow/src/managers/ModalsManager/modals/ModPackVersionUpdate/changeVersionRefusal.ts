import { extractErrorCodeCause } from "../../../../utils/rspcErrorText"

/** Stopped by Cancel or a quit: nothing changed, nothing to report. */
export function isChangeVersionCancelled(error: unknown): boolean {
  return extractErrorCodeCause(error)?.code === "MODPACK_CHECK_CANCELLED"
}

export type ChangeVersionRefusalText =
  | {
      key: "instances:_trn_change_version_unreachable"
      params: { platform: string }
    }
  | { key: "instances:_trn_change_version_unreachable_services" }
  | { key: "instances:_trn_change_version_gone" }
  | { key: "instances:_trn_change_version_record_damaged" }

/**
 * Translated text for a coded refusal (`ChangeVersionRefusal` in
 * imported_baseline.rs); undefined for other errors, shown as the core words them.
 */
export function changeVersionRefusalText(
  error: unknown
): ChangeVersionRefusalText | undefined {
  const cause = extractErrorCodeCause(error)
  switch (cause?.code) {
    case "MODPACK_CHECK_UNREACHABLE": {
      const platform = (cause.data as { platform?: unknown } | null | undefined)
        ?.platform
      return typeof platform === "string"
        ? {
            key: "instances:_trn_change_version_unreachable",
            params: { platform }
          }
        : { key: "instances:_trn_change_version_unreachable_services" }
    }
    case "MODPACK_VERSION_GONE":
      return { key: "instances:_trn_change_version_gone" }
    case "MODPACK_RECORD_DAMAGED":
      return { key: "instances:_trn_change_version_record_damaged" }
    default:
      return undefined
  }
}

/**
 * The selection, as long as the list offers it: the preselected installed
 * version may no longer be served, and changing to it would fail.
 */
export function offeredVersion(
  selected: string | null,
  versions: readonly { id: string }[]
): string | null {
  return selected !== null && versions.some((v) => v.id === selected)
    ? selected
    : null
}
