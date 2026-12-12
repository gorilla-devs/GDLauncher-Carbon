import { describe, expect, it } from "vitest"
import {
  deriveLoaderVersionSeed,
  loaderVersionIdFromTestId,
  pickSeededOption,
  type Loader
} from "./instances.js"

// The length of a real Forge version dropdown for one Minecraft release.
const OPTIONS = [
  "26.2-65.0.9",
  "26.2-65.0.8",
  "26.2-65.0.7",
  "26.2-65.0.6",
  "26.2-65.0.5",
  "26.2-65.0.4",
  "26.2-65.0.3",
  "26.2-65.0.2",
  "26.2-65.0.1",
  "26.2-65.0.0"
]

describe("pickSeededOption", () => {
  it("is deterministic for a given seed", () => {
    const a = pickSeededOption(OPTIONS, 12345)
    const b = pickSeededOption(OPTIONS, 12345)
    expect(a).toBe(b)
  })

  it("lets the seed actually drive the draw", () => {
    // Any two seeds may collide on a 10-element list, so sample many seeds
    // and require the draws to spread across the list.
    const distinct = new Set(
      Array.from({ length: 30 }, (_, seed) => pickSeededOption(OPTIONS, seed))
    )
    expect(distinct.size).toBeGreaterThan(5)
  })

  it("always returns one of the offered options, never a fabricated value", () => {
    for (let seed = 0; seed < 30; seed++) {
      expect(OPTIONS).toContain(pickSeededOption(OPTIONS, seed))
    }
  })

  it("returns the sole entry for a one-element list", () => {
    for (let seed = 0; seed < 10; seed++) {
      expect(pickSeededOption(["26.2-65.0.9"], seed)).toBe("26.2-65.0.9")
    }
  })

  it("throws a descriptive error on an empty list", () => {
    expect(() => pickSeededOption([], 1)).toThrow(/empty/i)
  })
})

describe("loaderVersionIdFromTestId", () => {
  it("recovers the id from a well-formed data-testid", () => {
    expect(
      loaderVersionIdFromTestId(
        "instance-creation-loader-version-option-1.20.1-47.4.22"
      )
    ).toBe("1.20.1-47.4.22")
  })

  it("recovers the id of whichever option Custom.tsx pre-selects (index 0), unaffected by its checkmark markup", () => {
    // `SelectItem` renders `<svg><title>Checked</title></svg>` before the
    // selected option's label, so `textContent` reads "Checked1.20.1-47.4.22".
    // The ids come from `data-testid`, which the checkmark never touches.
    const preSelectedOptionTestId =
      "instance-creation-loader-version-option-1.20.1-47.4.22"
    const id = loaderVersionIdFromTestId(preSelectedOptionTestId)
    expect(id).toBe("1.20.1-47.4.22")
    expect(id).not.toMatch(/^Checked/)
  })

  it("throws a descriptive error on an unprefixed testid", () => {
    expect(() =>
      loaderVersionIdFromTestId("not-a-loader-version-option")
    ).toThrow(/prefix/i)
  })
})

describe("deriveLoaderVersionSeed", () => {
  it("is deterministic for a given (baseSeed, loader, version)", () => {
    const a = deriveLoaderVersionSeed(12345, "forge", "1.20.1")
    const b = deriveLoaderVersionSeed(12345, "forge", "1.20.1")
    expect(a).toBe(b)
  })

  it("gives different (loader, version) pairs their own draw at one base seed", () => {
    // Each pick must be drawn independently, not land on the same percentile
    // of every list; sample many pairs at one base seed and require spread.
    const LOADERS: Loader[] = ["forge", "neoforge", "fabric", "quilt"]
    const VERSIONS = [
      "1.20.1",
      "1.16.5",
      "1.12.2",
      "1.7.10",
      "1.6.4",
      "26.2",
      "1.21.4",
      "1.19.2"
    ]
    const baseSeed = 469278827

    const picks = new Set<string>()
    for (const loader of LOADERS) {
      for (const version of VERSIONS) {
        const seed = deriveLoaderVersionSeed(baseSeed, loader, version)
        picks.add(pickSeededOption(OPTIONS, seed))
      }
    }
    expect(picks.size).toBeGreaterThan(5)
  })

  it("spreads across many base seeds too, for a fixed (loader, version)", () => {
    const picks = new Set(
      Array.from({ length: 30 }, (_, seed) =>
        pickSeededOption(
          OPTIONS,
          deriveLoaderVersionSeed(seed, "forge", "1.20.1")
        )
      )
    )
    expect(picks.size).toBeGreaterThan(5)
  })
})

// Only the two DOM waits and final attributes are driven; no browser exists.
import { waitForInstallComplete } from "./instances.js"
import type { Page } from "playwright"
function installPage(states: (string | null)[], failed = false): Page {
  let index = 0
  return {
    waitForFunction: async (
      predicate: (selector: string) => boolean,
      selector: string
    ) => {
      const prior = globalThis.document
      try {
        for (; index < states.length; index++) {
          const state = states[index]
          globalThis.document = {
            querySelector: () =>
              state === null ? null : { getAttribute: () => state }
          } as unknown as Document
          if (predicate(selector)) {
            index++
            return
          }
        }
        throw new Error("synthetic wait exhausted")
      } finally {
        globalThis.document = prior
      }
    },
    locator: () => ({
      getAttribute: async (attribute: string) =>
        attribute === "data-instance-failed"
          ? String(failed)
          : "synthetic failure"
    })
  } as unknown as Page
}
it.each([null, "running", "deleting"])(
  "does not accept %s then unchanged inactive as an install",
  async (state) => {
    await expect(
      waitForInstallComplete(installPage([state, "inactive"]), "target", {
        startTimeout: 10
      })
    ).rejects.toThrow(/never started/)
  }
)
it("does not accept always inactive", async () => {
  await expect(
    waitForInstallComplete(installPage(["inactive"]), "target", {
      startTimeout: 10
    })
  ).rejects.toThrow(/never started/)
})
it.each(["queued", "preparing"])(
  "accepts present %s then inactive",
  async (state) => {
    await waitForInstallComplete(installPage([state, "inactive"]), "target")
  }
)
it("rejects a failed final tile", async () => {
  await expect(
    waitForInstallComplete(
      installPage(["preparing", "inactive"], true),
      "target"
    )
  ).rejects.toThrow(/failed install task/)
})
