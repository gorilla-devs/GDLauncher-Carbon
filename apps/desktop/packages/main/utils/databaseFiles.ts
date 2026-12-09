// The names of the database files in the data folder, as the core spells them
// (crates/carbon_repos/src/backup.rs and compat.rs). Every TypeScript module
// that touches these files takes the names from here.

export const DATABASE = "gdl_conf.db"
export const DATABASE_SIDECARS = ["gdl_conf.db-wal", "gdl_conf.db-shm"] as const
/** The copy the core takes before it runs undo scripts. */
export const PRE_UNDO_SNAPSHOT = "gdl_conf.pre-downgrade.db"
/** One copy per release channel, taken before an update changes the database. */
export const BACKUPS = [
  "gdl_conf.backup-stable.db",
  "gdl_conf.backup-beta.db",
  "gdl_conf.backup-alpha.db",
  "gdl_conf.backup-snapshot.db"
] as const
/**
 * Written before a backup is restored: `{ backup, takenAt, at }`, the backup's
 * file name, when it was taken and when it was restored, in ms since the Unix
 * epoch. While it stands the core offers no backup; it removes it after the
 * next clean open.
 */
export const RESTORED_MARKER = "gdl_conf.restored.json"

/** Whether `name` is exactly one of the backup file names, with no folder. */
export function isBackupName(name: string): boolean {
  return (BACKUPS as readonly string[]).includes(name)
}
