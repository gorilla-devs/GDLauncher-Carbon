// @vitest-environment jsdom
import { afterEach, expect, it } from "vitest"
import {
  canResumeGuest,
  rememberGuest,
  startGuestSignIn,
  takeGuestSignIn
} from "./guest"

afterEach(() => {
  rememberGuest(false)
  takeGuestSignIn()
})

it("resumes only an explicit guest choice with current terms and no account", () => {
  expect(canResumeGuest(true, null)).toBe(false)
  rememberGuest(true)
  expect(canResumeGuest(false, null)).toBe(false)
  expect(canResumeGuest(true, "active")).toBe(false)
  expect(canResumeGuest(true, null)).toBe(true)
  rememberGuest(false)
  expect(canResumeGuest(true, null)).toBe(false)
})

it("takes the requested launch once and never encodes it in the URL", () => {
  expect(startGuestSignIn("/library/42", 42)).not.toContain("42")
  expect(takeGuestSignIn()).toEqual({ path: "/library/42", instanceId: 42 })
  expect(takeGuestSignIn()).toBeUndefined()
})

it("a later sign-in from navigation cannot replay an earlier Play action", () => {
  startGuestSignIn("/library", 42)
  startGuestSignIn("/search")
  expect(takeGuestSignIn()?.instanceId).toBeUndefined()
})
