import { describe, expect, it } from "vitest"
import {
  requiresDeletionConfirmation,
  supportsEnableToggle
} from "./addonCapabilities"

describe("supportsEnableToggle", () => {
  it("offers the toggle for every file-backed addon type", () => {
    for (const t of ["mods", "resourcepacks", "shaders", "datapacks"]) {
      expect(supportsEnableToggle(t)).toBe(true)
    }
  })

  it("withholds the toggle for worlds", () => {
    expect(supportsEnableToggle("worlds")).toBe(false)
  })

  // The backend already maps an unknown addon_type to `mods`, so keep the toggle.
  it("keeps the toggle for an unrecognised type", () => {
    expect(supportsEnableToggle("something-new")).toBe(true)
  })
})

describe("requiresDeletionConfirmation", () => {
  it("confirms only for worlds", () => {
    expect(requiresDeletionConfirmation("worlds")).toBe(true)
    for (const t of ["mods", "resourcepacks", "shaders", "datapacks"]) {
      expect(requiresDeletionConfirmation(t)).toBe(false)
    }
  })
})
