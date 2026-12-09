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
/**
 * The advice at the top of the startup error screen. `backupOffered`: the
 * screen offers Restore Previous Database.
 */
export function dbRecoveryAdvice(
  category?: DbRecoveryCategory,
  backupOffered = false
): string {
  switch (category) {
    case "locked":
      return "Another operation may hold a database lock. Wait for it to finish, then Restart."
    case "access":
      return "The database cannot be accessed. Check path availability, permissions and read-only storage, then Restart."
    case "storage":
      return "SQLite reported a storage or I/O failure. Check free space and storage availability, then Restart."
    case "corruption":
      return "SQLite reported corrupt or non-database bytes. Preserve the recovery files and contact support; a last-resort reset creates a fresh database."
    case "version":
      return "Database history differs from this build. Use a compatible launcher version or contact support before resetting metadata."
    case "downgrade":
      return backupOffered
        ? "A newer GDLauncher changed the database and this version could not change it back. Restore the previous database, or go back to the newer version."
        : "A newer GDLauncher changed the database and this version could not change it back. Go back to the newer version."
    case "interrupted_restore":
      return "A database restore did not finish, so GDLauncher will not open the database until its files are back together. Choose Recover Database below. It checks every file and changes nothing it cannot verify."
    case "unknown":
      return "Database initialization failed without a known cause. Restart, check for updates, or inspect the database folder with support before resetting metadata."
    default:
      return "Restart and check for updates first. Reset is a last resort for database metadata and may not resolve this failure."
  }
}
/** How long a reset or restore keeps its copy of the database once the launcher starts cleanly. */
export const RECOVERY_COPY_DAYS = 30
export const RESET_WARNING = `You'll need to sign in again. Active accounts, settings, preferences, Java configuration and library metadata return to defaults. Servers this version of GDLauncher has listed before come back from their folders with their settings. Instance, world, addon and server directories on disk remain. A complete recovery copy of existing database files is retained for manual recovery for ${RECOVERY_COPY_DAYS} days, so the drive needs room for it; it is not automatically merged or guaranteed healthy.`
