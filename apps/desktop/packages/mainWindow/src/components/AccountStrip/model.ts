import type { AccountStatus } from "@gd/core_module/bindings"

/** Accounts shown as faces besides the active one; the rest count in "+N". */
export const MAX_FACES = 3

/** The active account, a few others as faces in list order, and how many more. */
export function stripAccounts<A extends { uuid: string }>(
  accounts: readonly A[],
  activeUuid: string | null | undefined,
  maxFaces = MAX_FACES
): { active: A | undefined; faces: A[]; more: number } {
  const active = accounts.find((a) => a.uuid === activeUuid)
  const others = accounts.filter((a) => a !== active)
  return {
    active,
    faces: others.slice(0, maxFaces),
    more: Math.max(0, others.length - maxFaces)
  }
}

/** A warning while expired or refreshing, an error when invalid. */
export function needsAttention(
  status: AccountStatus
): "warning" | "error" | null {
  if (status === "invalid") return "error"
  if (status === "expired" || status === "refreshing") return "warning"
  return null
}
