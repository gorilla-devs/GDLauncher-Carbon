/**
 * Wording for the request being made. Callers snapshot it before the
 * mutation, since cache rows may refresh.
 */
export function worldVersionCopy(
  addonType: string | undefined,
  fileId: number | string | undefined,
  replacesMod: string | null | undefined,
  serverId?: number
) {
  return addonType === "world" && fileId != null && !!replacesMod && !serverId
    ? {
        action: "content:_trn_world_version_copy_action" as const,
        disclosure: "content:_trn_world_version_copy_disclosure" as const,
        completion: "content:_trn_world_version_copy_complete" as const
      }
    : undefined
}
