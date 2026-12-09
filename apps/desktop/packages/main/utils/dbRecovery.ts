/** Whitelisted guidance category; unrelated startup failures omit it. */
export type DbRecoveryCategory =
  | "locked"
  | "access"
  | "storage"
  | "corruption"
  | "version"
  | "downgrade"
  | "interrupted_restore"
  | "unknown"
export function dbRecoveryCategory(
  event: string,
  payload?: string
): DbRecoveryCategory {
  if (event === "DB_CORRUPT") return "corruption"
  if (event === "DB_DIVERGED") return "version"
  if (event === "DB_DOWNGRADE_FAILED") return "downgrade"
  // A migration history from a 2024 build that this build refuses to convert:
  // restarting or updating cannot change it, as with a diverged history.
  if (payload === "history") return "version"
  return payload === "locked" || payload === "access" || payload === "storage"
    ? payload
    : "unknown"
}
/**
 * Whether the startup error screen offers the database reset. A reset cannot
 * clear a lock, an access restriction or a storage fault, and it would cost
 * the sign-ins and settings of a database that is still whole.
 */
export function dbResetOffered(category?: DbRecoveryCategory): boolean {
  return (
    category !== "locked" && category !== "access" && category !== "storage"
  )
}
/** How long a reset or restore keeps its copy of the database once the launcher starts cleanly. */
export const RECOVERY_COPY_DAYS = 30
