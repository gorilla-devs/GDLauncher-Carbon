import { it, expect } from "vitest"
import { createCoreOutput } from "../coreOutput"
it("complete production core records retain a noncorruption cause", () => {
  const outcomes: any[] = []
  const core = createCoreOutput({
    log: () => {},
    settle: (r) => outcomes.push(r),
    record: () => {},
    progress: () => {}
  })
  for (const byte of Buffer.from("_STATUS_:DB_MIGRATION_FAILED|access\r\n"))
    core.push(Buffer.from([byte]))
  expect(outcomes).toHaveLength(1)
  expect(outcomes[0]).toMatchObject({ type: "error", dbRecovery: "access" })
})

it.each([
  ["DB_MIGRATION_FAILED", "locked", "locked"],
  ["DB_MIGRATION_FAILED", "storage", "storage"],
  ["DB_MIGRATION_FAILED", "history", "version"],
  ["DB_MIGRATION_FAILED", undefined, "unknown"],
  ["DB_MIGRATION_FAILED", "unrecognized", "unknown"],
  ["DB_CORRUPT", undefined, "corruption"],
  ["DB_DIVERGED", undefined, "version"],
  ["DB_DOWNGRADE_FAILED", undefined, "downgrade"]
])(
  "%s / %s preserves its whitelisted cause and offers no backup",
  (event, payload, category) => {
    const outcomes: any[] = []
    const core = createCoreOutput({
      log: () => {},
      settle: (r) => outcomes.push(r),
      record: () => {},
      progress: () => {}
    })
    core.push(Buffer.from(`_STATUS_:${event}${payload ? "|" + payload : ""}\n`))
    expect(outcomes[0]).toMatchObject({ type: "error", dbRecovery: category })
    expect(outcomes[0].backup).toBeUndefined()
  }
)
function settled(line: string) {
  const outcomes: any[] = []
  const core = createCoreOutput({
    log: () => {},
    settle: (r) => outcomes.push(r),
    record: () => {},
    progress: () => {}
  })
  for (const byte of Buffer.from(line)) core.push(Buffer.from([byte]))
  expect(outcomes).toHaveLength(1)
  return outcomes[0]
}
it.each([
  ["BACKWARDS_MIGRATION", "version"],
  ["DB_DIVERGED", "version"],
  ["DB_DOWNGRADE_FAILED", "downgrade"]
])(
  "%s naming a backup offers it on the startup error screen",
  (event, category) => {
    for (const backup of [
      "/synthetic/runtime/gdl_conf.backup-stable.db",
      "C:\\synthetic\\runtime\\gdl_conf.backup-beta.db"
    ])
      expect(
        settled(`_STATUS_:${event}|${backup}|1763942400000\r\n`)
      ).toMatchObject({
        type: "error",
        dbRecovery: category,
        backup: { path: backup, takenAt: 1763942400000 }
      })
  }
)
it.each([
  ["a bar", "/synthetic/run|time/gdl_conf.backup-stable.db"],
  ["a space", "/synthetic/my runtime/gdl_conf.backup-stable.db"],
  [
    "characters beyond ASCII",
    "/synthetic/Jörg Müller/数据/gdl_conf.backup-alpha.db"
  ],
  [
    "a Windows user folder",
    "C:\\Users\\Jo Smith\\AppData\\Roaming\\gdlauncher_carbon\\data\\gdl_conf.backup-beta.db"
  ]
])("a backup path with %s is offered whole", (_case, backup) => {
  // The date follows the last bar, so the path may hold any character.
  expect(
    settled(`_STATUS_:DB_DOWNGRADE_FAILED|${backup}|1763942400000\r\n`)
  ).toMatchObject({
    type: "error",
    dbRecovery: "downgrade",
    backup: { path: backup, takenAt: 1763942400000 }
  })
})
it("the first and the last date a screen can show are offered", () => {
  for (const takenAt of [1, 8.64e15])
    expect(
      settled(
        `_STATUS_:DB_DIVERGED|/synthetic/gdl_conf.backup-stable.db|${takenAt}\n`
      ).backup
    ).toEqual({ path: "/synthetic/gdl_conf.backup-stable.db", takenAt })
})
it.each(["BACKWARDS_MIGRATION", "DB_DIVERGED", "DB_DOWNGRADE_FAILED"])(
  "%s with a date that cannot be shown offers no backup",
  (event) => {
    // Zero would show as 1 January 1970, and past 8.64e15 ms a date is
    // invalid; neither can be shown as the day the copy was taken.
    for (const taken of [
      "soon",
      "",
      "12ms",
      "-5",
      "1.5",
      "0",
      "8640000000000001",
      String(Number.MAX_SAFE_INTEGER)
    ]) {
      const outcome = settled(
        `_STATUS_:${event}|/synthetic/gdl_conf.backup-stable.db|${taken}\n`
      )
      expect(outcome.backup).toBeUndefined()
      expect(outcome.type).toBe(
        event === "BACKWARDS_MIGRATION" ? "backwardsMigration" : "error"
      )
    }
    expect(
      settled(`_STATUS_:${event}|/synthetic/gdl_conf.backup-stable.db\n`).backup
    ).toBeUndefined()
  }
)
it("unrelated core error does not diagnose a database and backwards migration remains distinct", () => {
  const outcomes: any[] = []
  const core = createCoreOutput({
    log: () => {},
    settle: (r) => outcomes.push(r),
    record: () => {},
    progress: () => {}
  })
  core.fail("startup timeout")
  expect(outcomes[0].dbRecovery).toBeUndefined()
  const backwards = createCoreOutput({
    log: () => {},
    settle: (r) => outcomes.push(r),
    record: () => {},
    progress: () => {}
  })
  backwards.push(Buffer.from("_STATUS_:BACKWARDS_MIGRATION\n"))
  expect(outcomes[1].type).toBe("backwardsMigration")
  expect(outcomes[1].backup).toBeUndefined()
})
