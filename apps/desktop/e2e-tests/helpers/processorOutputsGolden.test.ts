import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import {
  requiredLibraryPaths,
  type Processor,
  type RequiredLibrary,
  type SidedDataEntry
} from "./processorOutputs.js"

const __dirname = path.dirname(fileURLToPath(import.meta.url))

/**
 * Checks this port against the real Rust `required_files`:
 * `required_files_matches_committed_golden` in `processor_outputs.rs` writes
 * `output.json` for `input.json` when `UPDATE_GOLDEN_PROCESSOR_OUTPUTS=1`, and
 * this test reads the same two files. A change on the Rust side then fails one
 * of the two tests until both agree.
 */
const GOLDEN_DIR = path.resolve(
  __dirname,
  "../../../../crates/carbon_app/fixtures/processor_outputs_golden"
)

interface GoldenCase {
  name: string
  processors: Processor[]
  data: Record<string, SidedDataEntry>
}

interface GoldenOutputCase {
  name: string
  required: RequiredLibrary[]
}

/**
 * Compares as sets: sorts by path (the Rust `outputs` map is a `HashMap`),
 * reads `expectedSha1: null` as `undefined`, and uses `/` separators, as the
 * golden does.
 */
function sortedByPath(required: RequiredLibrary[]): RequiredLibrary[] {
  return [...required]
    .map((f) => ({
      ...f,
      relativePath: f.relativePath.split(path.sep).join("/"),
      expectedSha1: f.expectedSha1 ?? undefined
    }))
    .sort((a, b) => a.relativePath.localeCompare(b.relativePath))
}

const inputPath = path.join(GOLDEN_DIR, "input.json")
const outputPath = path.join(GOLDEN_DIR, "output.json")

let cases: GoldenCase[] = []
let goldenOutput: GoldenOutputCase[] = []
let loadError: Error | undefined

try {
  cases = JSON.parse(fs.readFileSync(inputPath, "utf8")) as GoldenCase[]
  goldenOutput = JSON.parse(
    fs.readFileSync(outputPath, "utf8")
  ) as GoldenOutputCase[]
} catch (err) {
  loadError = err instanceof Error ? err : new Error(String(err))
}

describe("requiredLibraryPaths matches the Rust-generated golden", () => {
  it("golden fixture files are readable (run `cargo test -p carbon_app required_files_matches_committed_golden` first if not)", () => {
    if (loadError) throw loadError
    expect(cases.length).toBeGreaterThan(0)
    expect(goldenOutput.length).toBe(cases.length)
  })

  for (const goldenCase of cases) {
    it(`"${goldenCase.name}" matches the committed golden output`, () => {
      const expectedCase = goldenOutput.find((c) => c.name === goldenCase.name)
      expect(
        expectedCase,
        `no golden output case named "${goldenCase.name}" in ${outputPath}`
      ).toBeDefined()

      const computed = sortedByPath(
        requiredLibraryPaths(goldenCase.processors, goldenCase.data)
      )
      const expected = sortedByPath(expectedCase!.required)

      expect(computed).toEqual(expected)
    })
  }
})
