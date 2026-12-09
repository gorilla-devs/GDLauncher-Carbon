import { it, expect } from "vitest"
import {
  BACKUPS,
  DATABASE,
  DATABASE_SIDECARS,
  isBackupName,
  PRE_UNDO_SNAPSHOT,
  RESTORED_MARKER
} from "../databaseFiles"

it("spells every database file name as the core does", () => {
  expect(DATABASE).toBe("gdl_conf.db")
  expect(DATABASE_SIDECARS).toEqual(["gdl_conf.db-wal", "gdl_conf.db-shm"])
  expect(PRE_UNDO_SNAPSHOT).toBe("gdl_conf.pre-downgrade.db")
  expect(BACKUPS).toEqual([
    "gdl_conf.backup-stable.db",
    "gdl_conf.backup-beta.db",
    "gdl_conf.backup-alpha.db",
    "gdl_conf.backup-snapshot.db"
  ])
  expect(RESTORED_MARKER).toBe("gdl_conf.restored.json")
})

it.each(BACKUPS)("%s is a backup name", (name) => {
  expect(isBackupName(name)).toBe(true)
})

it.each([
  "gdl_conf.backup-.db",
  "gdl_conf.backup-stable.db.tmp",
  "gdl_conf.db",
  "gdl_conf.pre-downgrade.db",
  "data/gdl_conf.backup-stable.db",
  "data\\gdl_conf.backup-stable.db"
])("%s is not a backup name", (name) => {
  expect(isBackupName(name)).toBe(false)
})
