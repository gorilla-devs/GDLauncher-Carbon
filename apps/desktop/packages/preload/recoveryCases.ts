import {
  dbResetOffered,
  RECOVERY_COPY_DAYS,
  type DbRecoveryCategory
} from "../main/utils/dbRecovery"

export type RecoveryAction =
  | "restart"
  | "update"
  | "restore"
  | "recover"
  | "discord"
  | "reset"

export interface RecoveryCase {
  headline: string
  sentence: string
  primary: Exclude<RecoveryAction, "reset">
  /** The quiet links, in the order shown. Never holds `primary`. */
  links: RecoveryAction[]
}

export type RecoveryCause =
  | {
      screen: "fatal"
      moduleName?: string
      dbRecovery?: DbRecoveryCategory
      backup: boolean
    }
  | { screen: "newer" }

export const RESTORE_NOTE =
  "Sign-ins and settings changed since then are not included."

export const NO_NEWER_VERSION =
  "No newer version found. Install the version you used before."

export const RESET_TEXT = {
  headline: "Reset the database?",
  sentence:
    "You will sign in again, and settings and Java setup return to defaults. Instances, worlds, mods and servers on disk stay.",
  note: `The current database is kept for ${RECOVERY_COPY_DAYS} days in the data folder.`
}

const RESTART = "A restart often fixes this."
const VERSION_HEADLINE = "This version can't open your data"
const DOWNGRADE =
  "A newer GDLauncher changed it, and this version could not change it back."

const CASES = {
  core: {
    headline: "GDLauncher couldn't start",
    sentence: RESTART,
    primary: "restart",
    links: ["update", "discord", "reset"]
  },
  window: {
    headline: "GDLauncher stopped working",
    sentence: RESTART,
    primary: "restart",
    links: ["update", "discord", "reset"]
  },
  unknown: {
    headline: "GDLauncher couldn't open its database",
    sentence: RESTART,
    primary: "restart",
    links: ["update", "discord", "reset"]
  },
  locked: {
    headline: "The database is in use",
    sentence: "Another program may be using it. Close it, then restart.",
    primary: "restart",
    links: ["update", "discord"]
  },
  access: {
    headline: "GDLauncher can't reach its data",
    sentence:
      "Check that the folder is there and that you can write to it, then restart.",
    primary: "restart",
    links: ["update", "discord"]
  },
  storage: {
    headline: "The drive reported an error",
    sentence: "Check free space and that the drive is connected, then restart.",
    primary: "restart",
    links: ["update", "discord"]
  },
  corruption: {
    headline: "The database is damaged",
    sentence:
      "A reset makes a new one and keeps the damaged file. Ask on Discord first if you want it checked.",
    primary: "discord",
    links: ["restart", "update", "reset"]
  },
  interrupted_restore: {
    headline: "A restore did not finish",
    sentence:
      "GDLauncher will not open the database until its files are back together.",
    primary: "recover",
    links: ["restart", "update", "discord", "reset"]
  },
  versionBackup: {
    headline: VERSION_HEADLINE,
    sentence: "Another GDLauncher version changed it.",
    primary: "restore",
    links: ["restart", "update", "discord", "reset"]
  },
  version: {
    headline: VERSION_HEADLINE,
    sentence: "Another GDLauncher version changed it. Go back to that version.",
    primary: "update",
    links: ["discord", "reset"]
  },
  downgradeBackup: {
    headline: VERSION_HEADLINE,
    sentence: DOWNGRADE,
    primary: "restore",
    links: ["restart", "update", "discord", "reset"]
  },
  downgrade: {
    headline: VERSION_HEADLINE,
    sentence: `${DOWNGRADE} Go back to the newer version.`,
    primary: "update",
    links: ["discord", "reset"]
  },
  newer: {
    headline: VERSION_HEADLINE,
    sentence:
      "A newer GDLauncher changed it. Go back to that version to open it again.",
    primary: "update",
    links: ["discord", "reset"]
  }
} satisfies Record<string, RecoveryCase>

function pickRow(cause: RecoveryCause): RecoveryCase {
  if (cause.screen === "newer") return CASES.newer
  const { dbRecovery, backup } = cause
  if (dbRecovery === "version") {
    return backup ? CASES.versionBackup : CASES.version
  }
  if (dbRecovery === "downgrade") {
    return backup ? CASES.downgradeBackup : CASES.downgrade
  }
  if (dbRecovery) return CASES[dbRecovery]
  // Only the core's own startup names its module; the window's error boundary
  // and its global error handler (which passes a file name) are both window
  // errors.
  return cause.moduleName === "CoreModule" ? CASES.core : CASES.window
}

export function recoveryCase(cause: RecoveryCause): RecoveryCase {
  const row = pickRow(cause)
  const category = cause.screen === "fatal" ? cause.dbRecovery : undefined
  let { primary, links } = row
  // A backup the table has no row for still leads with Restore; the row's own
  // primary action becomes the first link.
  if (cause.screen === "fatal" && cause.backup && primary !== "restore") {
    links = [primary, ...links]
    primary = "restore"
  }
  return {
    headline: row.headline,
    sentence: row.sentence,
    primary,
    links: dbResetOffered(category)
      ? links
      : links.filter((link) => link !== "reset")
  }
}
