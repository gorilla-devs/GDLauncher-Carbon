import { expect, it } from "vitest"
import { coreProgress } from "./coreProgress"

it("puts the migration step first: the core announces it before the terms check", () => {
  expect(coreProgress(null, "UpdatingData")).toBe(5)
})

it("never steps back along the order a start that migrates prints its steps in", () => {
  // As the core printed them in a start that updated the database.
  const order = [
    "UpdatingData",
    "VerifyingTermsAndPrivacy",
    "LoadAndMigrate",
    "RefreshMSAuth",
    "XboxAuth",
    "McLogin",
    "MCEntitlements",
    "McProfile",
    "AccountRefreshComplete",
    "LaunchBackgroundTasks"
  ]
  let last: number | null = null
  for (const step of order) {
    const next = coreProgress(last, step)
    if (last !== null) expect(next, step).toBeGreaterThan(last)
    last = next
  }
  expect(last).toBe(100)
})

it("keeps the number of every known step", () => {
  const known = {
    VerifyingTermsAndPrivacy: 10,
    LoadAndMigrate: 20,
    RefreshMSAuth: 35,
    XboxAuth: 50,
    McLogin: 65,
    MCEntitlements: 77,
    McProfile: 88,
    AccountRefreshComplete: 95,
    LaunchBackgroundTasks: 100
  }
  for (const [name, value] of Object.entries(known))
    expect(coreProgress(null, name)).toBe(value)
})

it("keeps the last value for a step it does not know", () => {
  expect(coreProgress(35, "SomethingNew")).toBe(35)
  expect(coreProgress(null, "SomethingNew")).toBe(0)
})
