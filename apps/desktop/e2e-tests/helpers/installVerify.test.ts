import { createHash } from "node:crypto"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  sampleKeys,
  sha1OfFile,
  pathExists,
  verifyAssetIndex,
  verifyClientJar,
  verifyLibrariesAbsent,
  verifyLibrariesPresent
} from "./installVerify.js"

function sha1(data: Buffer | string): string {
  return createHash("sha1").update(data).digest("hex")
}

const expectedIndexSha1 = new Map<string, string>()

/** Builds `libraries/net/minecraft/client/<id>/<id>.jar` with `content`. */
async function writeClientJar(
  runtimePath: string,
  versionId: string,
  content: Buffer
): Promise<string> {
  const dir = path.join(
    runtimePath,
    "libraries",
    "net",
    "minecraft",
    "client",
    versionId
  )
  await fs.mkdir(dir, { recursive: true })
  const jarPath = path.join(dir, `${versionId}.jar`)
  await fs.writeFile(jarPath, content)
  return jarPath
}

async function writeAssetIndex(
  runtimePath: string,
  indexId: string,
  index: unknown
): Promise<void> {
  const dir = path.join(runtimePath, "assets", "indexes")
  await fs.mkdir(dir, { recursive: true })
  const raw = JSON.stringify(index)
  expectedIndexSha1.set(indexId, sha1(raw))
  await fs.writeFile(path.join(dir, `${indexId}.json`), raw)
}

/** Writes arbitrary (possibly non-JSON) bytes as an asset index file. */
async function writeRawAssetIndex(
  runtimePath: string,
  indexId: string,
  raw: string
): Promise<void> {
  const dir = path.join(runtimePath, "assets", "indexes")
  await fs.mkdir(dir, { recursive: true })
  expectedIndexSha1.set(indexId, sha1(raw))
  await fs.writeFile(path.join(dir, `${indexId}.json`), raw)
}

/** Writes a modern content-addressed asset object under assets/objects. */
async function writeAssetObject(
  runtimePath: string,
  hash: string,
  content: Buffer
): Promise<void> {
  const dir = path.join(runtimePath, "assets", "objects", hash.slice(0, 2))
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(path.join(dir, hash), content)
}

/** Writes a legacy/virtual asset under assets/virtual/<indexId>/<name>. */
async function writeVirtualAsset(
  runtimePath: string,
  indexId: string,
  name: string,
  content: Buffer
): Promise<void> {
  const target = path.join(runtimePath, "assets", "virtual", indexId, name)
  await fs.mkdir(path.dirname(target), { recursive: true })
  await fs.writeFile(target, content)
}

async function writeLibrary(
  runtimePath: string,
  relativePath: string,
  content: Buffer
): Promise<void> {
  const target = path.join(runtimePath, "libraries", relativePath)
  await fs.mkdir(path.dirname(target), { recursive: true })
  await fs.writeFile(target, content)
}

let runtimePath: string

beforeEach(async () => {
  expectedIndexSha1.clear()
  runtimePath = await fs.mkdtemp(
    path.join(os.tmpdir(), "gdl-e2e-installverify-")
  )
})

afterEach(async () => {
  vi.restoreAllMocks()
  await fs.rm(runtimePath, { recursive: true, force: true })
})

describe("sha1OfFile", () => {
  it("hashes file contents to a known sha1", async () => {
    const filePath = path.join(runtimePath, "hello.txt")
    await fs.writeFile(filePath, "hello")
    // Known test vector: sha1("hello") == aaf4c61d...
    await expect(sha1OfFile(filePath)).resolves.toBe(
      "aaf4c61ddcc5e8a2dabede0f3b482cd9aea9434d"
    )
  })
})

describe("verifyClientJar", () => {
  it("verifies clean when the jar exists and matches expectedSha1", async () => {
    const content = Buffer.from("fake client jar bytes")
    await writeClientJar(runtimePath, "1.20.1", content)

    const result = await verifyClientJar(runtimePath, "1.20.1", sha1(content))
    expect(result).toEqual({ ok: true, problems: [] })
  })

  it("verifies clean with no expectedSha1 as long as the jar exists", async () => {
    await writeClientJar(runtimePath, "1.20.1", Buffer.from("anything"))
    const result = await verifyClientJar(runtimePath, "1.20.1")
    expect(result).toEqual({ ok: true, problems: [] })
  })

  it("reports a missing client jar", async () => {
    const result = await verifyClientJar(runtimePath, "1.20.1", "deadbeef")
    expect(result.ok).toBe(false)
    expect(result.problems).toHaveLength(1)
    expect(result.problems[0]).toContain(
      path.join(
        runtimePath,
        "libraries",
        "net",
        "minecraft",
        "client",
        "1.20.1",
        "1.20.1.jar"
      )
    )
  })

  it("reports a sha1 mismatch naming both the expected and actual hash", async () => {
    const content = Buffer.from("original client jar bytes")
    const jarPath = await writeClientJar(runtimePath, "1.20.1", content)
    const expectedSha1 = sha1(content)

    // Flip a single byte: the size stays the same, and the check must still
    // catch it.
    const corrupted = Buffer.from(content)
    corrupted[0] ^= 0xff
    await fs.writeFile(jarPath, corrupted)
    const actualSha1 = sha1(corrupted)

    const result = await verifyClientJar(runtimePath, "1.20.1", expectedSha1)

    expect(result.ok).toBe(false)
    expect(result.problems).toHaveLength(1)
    expect(result.problems[0]).toContain(expectedSha1)
    expect(result.problems[0]).toContain(actualSha1)
    expect(expectedSha1).not.toBe(actualSha1)
  })
})

describe("verifyAssetIndex — modern layout", () => {
  async function buildModernTree(indexId: string, count: number) {
    const entries: Record<
      string,
      { name: string; content: Buffer; hash: string }
    > = {}
    const objects: Record<string, { hash: string; size: number }> = {}

    for (let i = 0; i < count; i++) {
      const name = `sounds/asset-${String(i).padStart(4, "0")}.ogg`
      const content = Buffer.from(`content-${indexId}-${i}`)
      const hash = sha1(content)
      entries[name] = { name, content, hash }
      objects[name] = { hash, size: content.length }
      await writeAssetObject(runtimePath, hash, content)
    }

    await writeAssetIndex(runtimePath, indexId, { objects })
    return entries
  }

  it("verifies a well-formed modern tree clean", async () => {
    await buildModernTree("modern-index", 5)
    const result = await verifyAssetIndex(
      runtimePath,
      "modern-index",
      expectedIndexSha1.get("modern-index")
    )
    expect(result).toEqual({ ok: true, problems: [] })
  })

  it("reports a missing asset index file", async () => {
    const result = await verifyAssetIndex(
      runtimePath,
      "does-not-exist",
      "0".repeat(40)
    )
    expect(result.ok).toBe(false)
    expect(result.problems).toHaveLength(1)
    expect(result.problems[0]).toContain(
      path.join(runtimePath, "assets", "indexes", "does-not-exist.json")
    )
  })

  it("reports invalid JSON in the index file as a problem, not a thrown exception", async () => {
    await writeRawAssetIndex(
      runtimePath,
      "truncated-index",
      '{"objects": {"a.png": {"hash": "abc'
    )

    // A parse error is reported as a problem, never thrown, so one bad version
    // does not abort the whole matrix run.
    await expect(
      verifyAssetIndex(
        runtimePath,
        "truncated-index",
        expectedIndexSha1.get("truncated-index")
      )
    ).resolves.toMatchObject({ ok: false })
    const result = await verifyAssetIndex(
      runtimePath,
      "truncated-index",
      expectedIndexSha1.get("truncated-index")
    )
    expect(result.problems).toHaveLength(1)
    expect(result.problems[0]).toContain("not valid JSON")
  })

  it('reports a missing "objects" key as distinct from an empty map', async () => {
    // A write cut off before `objects` must not verify clean as an empty map.
    await writeAssetIndex(runtimePath, "no-objects-key-index", {
      virtual: false
    })

    const result = await verifyAssetIndex(
      runtimePath,
      "no-objects-key-index",
      expectedIndexSha1.get("no-objects-key-index")
    )
    expect(result.ok).toBe(false)
    expect(result.problems).toHaveLength(1)
    expect(result.problems[0]).toContain('no "objects" key')
  })

  it('reports an empty "objects" map as distinct from a missing key', async () => {
    await writeAssetIndex(runtimePath, "empty-objects-index", { objects: {} })

    const result = await verifyAssetIndex(
      runtimePath,
      "empty-objects-index",
      expectedIndexSha1.get("empty-objects-index")
    )
    expect(result.ok).toBe(false)
    expect(result.problems).toHaveLength(1)
    expect(result.problems[0]).toContain("empty")
  })

  it("gives the missing-key and empty-map problems different wording", async () => {
    await writeAssetIndex(runtimePath, "no-key", { virtual: false })
    await writeAssetIndex(runtimePath, "empty-map", { objects: {} })

    const [missingKeyResult, emptyMapResult] = await Promise.all([
      verifyAssetIndex(runtimePath, "no-key", expectedIndexSha1.get("no-key")),
      verifyAssetIndex(
        runtimePath,
        "empty-map",
        expectedIndexSha1.get("empty-map")
      )
    ])

    expect(missingKeyResult.problems[0]).not.toBe(emptyMapResult.problems[0])
  })

  it("reports a null or hash-less object entry as a problem, not a thrown exception", async () => {
    // The file parses and `objects` is a map, but one entry is corrupt. It
    // must be reported as a problem, not thrown.
    const content = Buffer.from("valid asset bytes")
    const hash = sha1(content)
    await writeAssetObject(runtimePath, hash, content)

    await writeAssetIndex(runtimePath, "malformed-entries-index", {
      objects: {
        "valid.ogg": { hash, size: content.length },
        "null-entry.ogg": null,
        "no-hash.ogg": { size: 4 }
      }
    })

    await expect(
      verifyAssetIndex(
        runtimePath,
        "malformed-entries-index",
        expectedIndexSha1.get("malformed-entries-index")
      )
    ).resolves.toMatchObject({ ok: false })

    const result = await verifyAssetIndex(
      runtimePath,
      "malformed-entries-index",
      expectedIndexSha1.get("malformed-entries-index")
    )
    expect(result.problems.some((p) => p.includes("null-entry.ogg"))).toBe(true)
    expect(result.problems.some((p) => p.includes("no-hash.ogg"))).toBe(true)
    // The well-formed entry beside them is still checked and passes.
    expect(result.problems.some((p) => p.includes("valid.ogg"))).toBe(false)
  })

  it("reports an index object absent from disk, naming the object", async () => {
    const entries = await buildModernTree("missing-object-index", 3)
    const missingName = Object.keys(entries)[0]
    const missingHash = entries[missingName].hash
    const objectPath = path.join(
      runtimePath,
      "assets",
      "objects",
      missingHash.slice(0, 2),
      missingHash
    )
    await fs.rm(objectPath)

    const result = await verifyAssetIndex(
      runtimePath,
      "missing-object-index",
      expectedIndexSha1.get("missing-object-index")
    )
    expect(result.ok).toBe(false)
    expect(result.problems.some((p) => p.includes(missingName))).toBe(true)
    expect(result.problems.some((p) => p.includes(missingHash))).toBe(true)
  })

  it("reports a sampled object whose content does not match its content-addressed name", async () => {
    // Below the sample size, so every object is checked.
    const entries = await buildModernTree("corrupt-object-index", 4)
    const corruptedName = Object.keys(entries)[0]
    const corruptedHash = entries[corruptedName].hash
    const objectPath = path.join(
      runtimePath,
      "assets",
      "objects",
      corruptedHash.slice(0, 2),
      corruptedHash
    )
    // Overwrite the bytes in place, so the file is still named after the old
    // hash: a content mismatch, not a missing file.
    await fs.writeFile(objectPath, Buffer.from("tampered bytes"))

    const result = await verifyAssetIndex(
      runtimePath,
      "corrupt-object-index",
      expectedIndexSha1.get("corrupt-object-index")
    )
    expect(result.ok).toBe(false)
    expect(result.problems.some((p) => p.includes(corruptedName))).toBe(true)
    expect(result.problems.some((p) => p.includes(corruptedHash))).toBe(true)
  })

  it("samples deterministically: two runs over the same tree flag the same problems", async () => {
    // A tree past the sample size with one corrupted object in the middle of
    // the key space. Both runs must sample the same objects.
    const entries = await buildModernTree("determinism-index", 60)
    const corruptedName = Object.keys(entries)[30]
    const corruptedHash = entries[corruptedName].hash
    const objectPath = path.join(
      runtimePath,
      "assets",
      "objects",
      corruptedHash.slice(0, 2),
      corruptedHash
    )
    await fs.writeFile(objectPath, Buffer.from("tampered bytes"))

    const first = await verifyAssetIndex(
      runtimePath,
      "determinism-index",
      expectedIndexSha1.get("determinism-index")
    )
    const second = await verifyAssetIndex(
      runtimePath,
      "determinism-index",
      expectedIndexSha1.get("determinism-index")
    )

    // Both runs coming back clean would also be equal, so require that the
    // corruption is found.
    expect(first.ok).toBe(false)
    expect(first.problems.some((p) => p.includes(corruptedName))).toBe(true)
    expect(first).toEqual(second)
  })
})

describe("verifyAssetIndex — legacy/virtual layout", () => {
  it("verifies a well-formed legacy/virtual tree clean", async () => {
    const objects: Record<string, { hash: string; size: number }> = {}
    const names = [
      "sound/random/click.ogg",
      "lang/en_us.lang",
      "icons/icon_16x16.png"
    ]

    for (const name of names) {
      const content = Buffer.from(`legacy-${name}`)
      const hash = sha1(content)
      objects[name] = { hash, size: content.length }
      await writeVirtualAsset(runtimePath, "legacy", name, content)
    }

    await writeAssetIndex(runtimePath, "legacy", { virtual: true, objects })

    const result = await verifyAssetIndex(
      runtimePath,
      "legacy",
      expectedIndexSha1.get("legacy")
    )
    expect(result).toEqual({ ok: true, problems: [] })
  })

  it("does not false-positive on a legacy tree by expecting content-addressed objects", async () => {
    // Legacy assets live under assets/virtual/<indexId>/<name>, not under
    // assets/objects; a modern-only check would call each one missing.
    const content = Buffer.from("legacy sound bytes")
    const hash = sha1(content)
    await writeVirtualAsset(
      runtimePath,
      "legacy",
      "sound/random/click.ogg",
      content
    )
    await writeAssetIndex(runtimePath, "legacy", {
      virtual: true,
      objects: { "sound/random/click.ogg": { hash, size: content.length } }
    })

    const result = await verifyAssetIndex(
      runtimePath,
      "legacy",
      expectedIndexSha1.get("legacy")
    )
    expect(result.ok).toBe(true)
    expect(result.problems).toEqual([])
  })

  it("reports a missing object in a legacy tree at its virtual path", async () => {
    const content = Buffer.from("legacy sound bytes")
    const hash = sha1(content)
    // Leave the virtual asset file out.
    await writeAssetIndex(runtimePath, "legacy-missing", {
      virtual: true,
      objects: { "sound/random/click.ogg": { hash, size: content.length } }
    })

    const result = await verifyAssetIndex(
      runtimePath,
      "legacy-missing",
      expectedIndexSha1.get("legacy-missing")
    )
    expect(result.ok).toBe(false)
    expect(
      result.problems.some((p) => p.includes("sound/random/click.ogg"))
    ).toBe(true)
    expect(
      result.problems.some((p) =>
        p.includes(path.join("assets", "virtual", "legacy-missing"))
      )
    ).toBe(true)
  })
})

describe("verifyLibrariesPresent", () => {
  it("verifies clean when every library exists", async () => {
    const relPaths = [
      "com/google/guava/guava/31.1-jre/guava-31.1-jre.jar",
      "org/ow2/asm/asm/9.3/asm-9.3.jar"
    ]
    for (const rel of relPaths) {
      await writeLibrary(runtimePath, rel, Buffer.from("jar bytes"))
    }

    const result = await verifyLibrariesPresent(runtimePath, relPaths)
    expect(result).toEqual({ ok: true, problems: [] })
  })

  it("reports every missing library, not just the first", async () => {
    const present = "com/google/guava/guava/31.1-jre/guava-31.1-jre.jar"
    const missingA = "org/ow2/asm/asm/9.3/asm-9.3.jar"
    const missingB =
      "net/fabricmc/fabric-loader/0.14.21/fabric-loader-0.14.21.jar"

    await writeLibrary(runtimePath, present, Buffer.from("jar bytes"))

    const result = await verifyLibrariesPresent(runtimePath, [
      present,
      missingA,
      missingB
    ])

    expect(result.ok).toBe(false)
    expect(result.problems).toHaveLength(2)
    expect(
      result.problems.some((p) => p.includes(path.normalize(missingA)))
    ).toBe(true)
    expect(
      result.problems.some((p) => p.includes(path.normalize(missingB)))
    ).toBe(true)
  })
})

describe("sampleKeys", () => {
  it("is deterministic for the same input", () => {
    const keys = Array.from({ length: 500 }, (_, i) => `key-${i}`)
    expect(sampleKeys(keys)).toEqual(sampleKeys(keys))
  })

  it("returns every key when there are fewer than the sample size", () => {
    const keys = ["b", "a", "c"]
    expect(sampleKeys(keys, 20)).toEqual(["a", "b", "c"])
  })

  it("caps the sample at the requested size", () => {
    const keys = Array.from({ length: 1000 }, (_, i) => `key-${i}`)
    expect(sampleKeys(keys, 20)).toHaveLength(20)
  })
})

describe("verifyLibrariesAbsent", () => {
  it("verifies clean when none of the paths exist", async () => {
    const result = await verifyLibrariesAbsent(runtimePath, [
      "net/minecraftforge/forge/1.20.1-47.2.0/forge-1.20.1-47.2.0-client.jar",
      "org/ow2/asm/asm/9.3/asm-9.3.jar"
    ])
    expect(result).toEqual({ ok: true, problems: [] })
  })

  it("reports every path that still exists, not just the first", async () => {
    const goneA = "org/ow2/asm/asm/9.3/asm-9.3.jar"
    const stillThereA =
      "net/minecraftforge/forge/1.20.1-47.2.0/forge-1.20.1-47.2.0-client.jar"
    const stillThereB = "net/minecraft/client/1.20.1/client-1.20.1-srg.jar"

    await writeLibrary(runtimePath, stillThereA, Buffer.from("jar bytes"))
    await writeLibrary(runtimePath, stillThereB, Buffer.from("jar bytes"))

    const result = await verifyLibrariesAbsent(runtimePath, [
      goneA,
      stillThereA,
      stillThereB
    ])

    expect(result.ok).toBe(false)
    expect(result.problems).toHaveLength(2)
    expect(result.problems.some((p) => p.includes(stillThereA))).toBe(true)
    expect(result.problems.some((p) => p.includes(stillThereB))).toBe(true)
    expect(result.problems.some((p) => p.includes(goneA))).toBe(false)
  })

  it("verifies clean on an empty path list", async () => {
    const result = await verifyLibrariesAbsent(runtimePath, [])
    expect(result).toEqual({ ok: true, problems: [] })
  })
})

describe("asset index identity", () => {
  it("rejects a same-size nonempty subset after original objects are removed", async () => {
    const contents = [Buffer.from("a"), Buffer.from("b"), Buffer.from("c")]
    const hashes = contents.map(sha1)
    const original = JSON.stringify({
      objects: Object.fromEntries(
        hashes.map((hash, i) => [String(i), { hash, size: 1 }])
      )
    })
    const subset = JSON.stringify({
      objects: { "0": { hash: hashes[0], size: 1 } }
    }).padEnd(Buffer.byteLength(original), " ")
    expect(Buffer.byteLength(subset)).toBe(Buffer.byteLength(original))
    const retainedExpectedSha1 = sha1(original)
    expect(sha1(subset)).not.toBe(retainedExpectedSha1)
    await writeRawAssetIndex(runtimePath, "identity", original)
    for (let i = 0; i < contents.length; i++)
      await writeAssetObject(runtimePath, hashes[i], contents[i])
    expect(
      (await verifyAssetIndex(runtimePath, "identity", retainedExpectedSha1)).ok
    ).toBe(true)
    for (const hash of hashes.slice(1))
      await fs.rm(
        path.join(runtimePath, "assets/objects", hash.slice(0, 2), hash)
      )
    const missing = await verifyAssetIndex(
      runtimePath,
      "identity",
      retainedExpectedSha1
    )
    expect(missing.ok).toBe(false)
    expect(missing.problems.filter((p) => p.includes("missing"))).toHaveLength(
      2
    )
    await writeRawAssetIndex(runtimePath, "identity", subset)
    const result = await verifyAssetIndex(
      runtimePath,
      "identity",
      retainedExpectedSha1
    )
    expect(result.ok).toBe(false)
    expect(result.problems.join("\n")).toContain("sha1")
  })
  it.each([undefined, "", "abc", "z".repeat(40), 42])(
    "rejects absent or invalid expected SHA1 %s",
    async (expected) => {
      const content = Buffer.from("asset")
      await writeAssetObject(runtimePath, sha1(content), content)
      await writeAssetIndex(runtimePath, "expected", {
        objects: { a: { hash: sha1(content), size: content.length } }
      })
      const result = await verifyAssetIndex(
        runtimePath,
        "expected",
        expected as string
      )
      expect(result.ok).toBe(false)
      expect(result.problems.join("\n")).toContain("expected")
    }
  )
  it("hashes and parses the same single raw read even if the file changes afterward", async () => {
    const content = Buffer.from("asset")
    const raw = JSON.stringify({
      objects: { a: { hash: sha1(content), size: content.length } }
    })
    await writeRawAssetIndex(runtimePath, "single-read", raw)
    await writeAssetObject(runtimePath, sha1(content), content)
    const indexPath = path.join(runtimePath, "assets/indexes/single-read.json")
    const readFile = fs.readFile.bind(fs)
    let indexReads = 0
    vi.spyOn(fs, "readFile").mockImplementation(
      async (...args: Parameters<typeof fs.readFile>) => {
        const result = await readFile(...args)
        // eslint-disable-next-line @typescript-eslint/no-base-to-string -- path arguments are strings in this test
        if (String(args[0]) === indexPath) {
          indexReads++
          await fs.writeFile(indexPath, "{}")
        }
        return result
      }
    )
    expect(
      await verifyAssetIndex(
        runtimePath,
        "single-read",
        sha1(raw).toUpperCase()
      )
    ).toEqual({ ok: true, problems: [] })
    expect(indexReads).toBe(1)
  })
})
it("rejects library directories while retaining generic deletion semantics", async () => {
  const target = path.join(runtimePath, "libraries/loader-1.0.jar")
  await fs.mkdir(target, { recursive: true })
  expect(await pathExists(target)).toBe(true)
  expect(
    (await verifyLibrariesAbsent(runtimePath, ["loader-1.0.jar"])).ok
  ).toBe(false)
  const result = await verifyLibrariesPresent(runtimePath, ["loader-1.0.jar"])
  expect(result.ok).toBe(false)
  expect(result.problems.join("\n")).toContain("directory")
})
it("reports unsuccessful library stat below a regular file (ENOTDIR)", async () => {
  await writeLibrary(runtimePath, "parent", Buffer.from("file"))
  expect(
    (await verifyLibrariesPresent(runtimePath, ["parent/loader.jar"])).ok
  ).toBe(false)
})
