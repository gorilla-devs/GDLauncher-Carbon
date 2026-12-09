import { describe, it, expect } from "vitest"
import {
  recoveryCase,
  RESET_TEXT,
  RESTORE_NOTE,
  NO_NEWER_VERSION,
  type RecoveryCause,
  type RecoveryCase
} from "./recoveryCases"

const START = "A restart often fixes this."
const VERSION_HEADLINE = "This version can't open your data"

const rows: [RecoveryCause, RecoveryCase][] = [
  [
    { screen: "fatal", moduleName: "CoreModule", backup: false },
    {
      headline: "GDLauncher couldn't start",
      sentence: START,
      primary: "restart",
      links: ["update", "discord", "reset"]
    }
  ],
  [
    { screen: "fatal", moduleName: "Window", backup: false },
    {
      headline: "GDLauncher stopped working",
      sentence: START,
      primary: "restart",
      links: ["update", "discord", "reset"]
    }
  ],
  [
    {
      screen: "fatal",
      moduleName: "CoreModule",
      dbRecovery: "unknown",
      backup: false
    },
    {
      headline: "GDLauncher couldn't open its database",
      sentence: START,
      primary: "restart",
      links: ["update", "discord", "reset"]
    }
  ],
  [
    {
      screen: "fatal",
      moduleName: "CoreModule",
      dbRecovery: "locked",
      backup: false
    },
    {
      headline: "The database is in use",
      sentence: "Another program may be using it. Close it, then restart.",
      primary: "restart",
      links: ["update", "discord"]
    }
  ],
  [
    {
      screen: "fatal",
      moduleName: "CoreModule",
      dbRecovery: "access",
      backup: false
    },
    {
      headline: "GDLauncher can't reach its data",
      sentence:
        "Check that the folder is there and that you can write to it, then restart.",
      primary: "restart",
      links: ["update", "discord"]
    }
  ],
  [
    {
      screen: "fatal",
      moduleName: "CoreModule",
      dbRecovery: "storage",
      backup: false
    },
    {
      headline: "The drive reported an error",
      sentence:
        "Check free space and that the drive is connected, then restart.",
      primary: "restart",
      links: ["update", "discord"]
    }
  ],
  [
    {
      screen: "fatal",
      moduleName: "CoreModule",
      dbRecovery: "corruption",
      backup: false
    },
    {
      headline: "The database is damaged",
      sentence:
        "A reset makes a new one and keeps the damaged file. Ask on Discord first if you want it checked.",
      primary: "discord",
      links: ["restart", "update", "reset"]
    }
  ],
  [
    {
      screen: "fatal",
      moduleName: "CoreModule",
      dbRecovery: "interrupted_restore",
      backup: false
    },
    {
      headline: "A restore did not finish",
      sentence:
        "GDLauncher will not open the database until its files are back together.",
      primary: "recover",
      links: ["restart", "update", "discord", "reset"]
    }
  ],
  [
    {
      screen: "fatal",
      moduleName: "CoreModule",
      dbRecovery: "version",
      backup: true
    },
    {
      headline: VERSION_HEADLINE,
      sentence: "Another GDLauncher version changed it.",
      primary: "restore",
      links: ["restart", "update", "discord", "reset"]
    }
  ],
  [
    {
      screen: "fatal",
      moduleName: "CoreModule",
      dbRecovery: "version",
      backup: false
    },
    {
      headline: VERSION_HEADLINE,
      sentence:
        "Another GDLauncher version changed it. Go back to that version.",
      primary: "update",
      links: ["discord", "reset"]
    }
  ],
  [
    {
      screen: "fatal",
      moduleName: "CoreModule",
      dbRecovery: "downgrade",
      backup: true
    },
    {
      headline: VERSION_HEADLINE,
      sentence:
        "A newer GDLauncher changed it, and this version could not change it back.",
      primary: "restore",
      links: ["restart", "update", "discord", "reset"]
    }
  ],
  [
    {
      screen: "fatal",
      moduleName: "CoreModule",
      dbRecovery: "downgrade",
      backup: false
    },
    {
      headline: VERSION_HEADLINE,
      sentence:
        "A newer GDLauncher changed it, and this version could not change it back. Go back to the newer version.",
      primary: "update",
      links: ["discord", "reset"]
    }
  ],
  [
    { screen: "newer" },
    {
      headline: VERSION_HEADLINE,
      sentence:
        "A newer GDLauncher changed it. Go back to that version to open it again.",
      primary: "update",
      links: ["discord", "reset"]
    }
  ]
]

describe("recoveryCase", () => {
  it.each(rows)("%j", (cause, expected) => {
    expect(recoveryCase(cause)).toEqual(expected)
  })

  it("a category decides the row even for a window error", () => {
    expect(
      recoveryCase({
        screen: "fatal",
        moduleName: "Window",
        dbRecovery: "locked",
        backup: false
      }).headline
    ).toBe("The database is in use")
  })

  it.each([
    ["another module name", "index.html -> assets -> main.js"],
    ["no module name", undefined]
  ])("a failure with %s is a window error", (_, moduleName) => {
    expect(
      recoveryCase({ screen: "fatal", moduleName, backup: false }).headline
    ).toBe("GDLauncher stopped working")
  })

  it("a backup the table has no row for still leads with Restore", () => {
    expect(
      recoveryCase({ screen: "fatal", dbRecovery: "unknown", backup: true })
    ).toEqual({
      headline: "GDLauncher couldn't open its database",
      sentence: START,
      primary: "restore",
      links: ["restart", "update", "discord", "reset"]
    })
  })

  it.each(["locked", "access", "storage"] as const)(
    "a %s database is never offered the reset",
    (dbRecovery) => {
      expect(
        recoveryCase({ screen: "fatal", dbRecovery, backup: false }).links
      ).not.toContain("reset")
    }
  )

  it("no case lists its primary action again as a link", () => {
    for (const [cause] of rows) {
      const c = recoveryCase(cause)
      expect(c.links).not.toContain(c.primary)
    }
  })

  it("the reset texts are the spec's", () => {
    expect(RESET_TEXT).toEqual({
      headline: "Reset the database?",
      sentence:
        "You will sign in again, and settings and Java setup return to defaults. Instances, worlds, mods and servers on disk stay.",
      note: "The current database is kept for 30 days in the data folder."
    })
  })

  it("the fixed notes are the spec's", () => {
    expect(RESTORE_NOTE).toBe(
      "Sign-ins and settings changed since then are not included."
    )
    expect(NO_NEWER_VERSION).toBe(
      "No newer version found. Install the version you used before."
    )
  })
})
