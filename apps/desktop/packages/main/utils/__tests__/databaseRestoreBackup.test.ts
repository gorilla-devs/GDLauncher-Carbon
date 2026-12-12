import { it, expect, describe } from "vitest"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import {
  assertDatabaseRestoreReady,
  recoverInterruptedRestore,
  restoreDatabaseSnapshot
} from "../databaseRestore"

const TAKEN_AT = 1763942400000
const ORIGINALS: [string, string][] = [
  ["gdl_conf.db", "original"],
  ["gdl_conf.db-wal", "wal"],
  ["gdl_conf.db-shm", "shm"]
]
async function folder() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "gdl-backup-"))
  for (const [name, bytes] of ORIGINALS)
    await fs.writeFile(path.join(root, name), bytes)
  const backup = path.join(root, "gdl_conf.backup-stable.db")
  await fs.writeFile(backup, "stable copy")
  let stopped = 0,
    restarted = 0
  return {
    root,
    backup,
    // What the core named in this start: the stable backup.
    offer: { path: backup, takenAt: TAKEN_AT },
    stopCore: async () => {
      stopped++
    },
    restart: () => {
      restarted++
    },
    get stopped() {
      return stopped
    },
    get restarted() {
      return restarted
    }
  }
}
async function unchanged(root: string) {
  for (const [name, bytes] of ORIGINALS)
    expect(await fs.readFile(path.join(root, name), "utf8")).toBe(bytes)
}
const marker = (root: string) => path.join(root, "gdl_conf.restored.json")
async function present(file: string) {
  return fs.lstat(file).then(
    () => true,
    () => false
  )
}
/** Every name in `root` that is neither a database file nor a bundle. */
async function strays(root: string) {
  return (await fs.readdir(root)).filter(
    (name) =>
      !name.startsWith("gdl_conf.restore-originals-") &&
      ![
        "gdl_conf.db",
        "gdl_conf.db-wal",
        "gdl_conf.db-shm",
        "gdl_conf.backup-stable.db",
        "gdl_conf.restored.json"
      ].includes(name)
  )
}

describe("restore from a backup", () => {
  it("copies the backup into place, keeps the originals and records the restore", async () => {
    const value = await folder()
    const before = Date.now()
    const result = await restoreDatabaseSnapshot(
      value.root,
      value.backup,
      value
    )
    expect(result).toMatchObject({ ok: true })
    expect(value.stopped).toBe(1)
    expect(value.restarted).toBe(1)
    expect(
      await fs.readFile(path.join(value.root, "gdl_conf.db"), "utf8")
    ).toBe("stable copy")
    for (const name of ["gdl_conf.db-wal", "gdl_conf.db-shm"])
      expect(await present(path.join(value.root, name))).toBe(false)
    const bundle = result.ok ? result.recoveryPath : ""
    expect(path.basename(bundle)).toMatch(
      /^gdl_conf\.restore-originals-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
    )
    expect(path.dirname(bundle)).toBe(await fs.realpath(value.root))
    await unchanged(bundle)
    // The refused files only: the staged copy of the backup is gone once
    // the restore is done.
    expect((await fs.readdir(bundle)).sort()).toEqual([
      "gdl_conf.db",
      "gdl_conf.db-shm",
      "gdl_conf.db-wal"
    ])
    // Copied, never moved or changed: the backup stays for another restore.
    expect(await fs.readFile(value.backup, "utf8")).toBe("stable copy")
    const recorded = JSON.parse(await fs.readFile(marker(value.root), "utf8"))
    expect(recorded).toEqual({
      backup: "gdl_conf.backup-stable.db",
      takenAt: TAKEN_AT,
      at: expect.any(Number)
    })
    expect(recorded.at).toBeGreaterThanOrEqual(before)
    expect(recorded.at).toBeLessThanOrEqual(Date.now())
    expect(await strays(value.root)).toEqual([])
    await assertDatabaseRestoreReady(value.root)
  })

  it.each([
    "gdl_conf.backup-beta.db",
    "gdl_conf.backup-alpha.db",
    "gdl_conf.backup-snapshot.db"
  ])("restores from %s", async (name) => {
    const value = await folder()
    await fs.writeFile(path.join(value.root, name), `copy ${name}`)
    const result = await restoreDatabaseSnapshot(
      value.root,
      path.join(value.root, name),
      { ...value, offer: { path: path.join(value.root, name), takenAt: 7 } }
    )
    expect(result).toMatchObject({ ok: true })
    expect(
      await fs.readFile(path.join(value.root, "gdl_conf.db"), "utf8")
    ).toBe(`copy ${name}`)
    expect(
      JSON.parse(await fs.readFile(marker(value.root), "utf8")).backup
    ).toBe(name)
  })

  it.each([
    "gdl_conf.pre-downgrade.db",
    "gdl_conf.db",
    "gdl_conf.backup-.db",
    "gdl_conf.backup-stable.db.tmp",
    "notes.txt"
  ])("refuses %s, which is not a backup", async (name) => {
    const value = await folder()
    await fs.writeFile(path.join(value.root, name), "foreign").catch(() => {})
    const result = await restoreDatabaseSnapshot(
      value.root,
      path.join(value.root, name),
      value
    )
    expect(result).toEqual({
      ok: false,
      message: "This copy can't be restored. Restart GDLauncher and try again."
    })
    expect(value.stopped).toBe(0)
    expect(await present(marker(value.root))).toBe(false)
  })

  it("refuses a backup outside the data folder", async () => {
    const value = await folder()
    const other = await fs.mkdtemp(path.join(os.tmpdir(), "gdl-other-"))
    await fs.writeFile(path.join(other, "gdl_conf.backup-stable.db"), "foreign")
    const result = await restoreDatabaseSnapshot(
      value.root,
      path.join(other, "gdl_conf.backup-stable.db"),
      value
    )
    expect(result).toEqual({
      ok: false,
      message: "This copy can't be restored. Restart GDLauncher and try again."
    })
    expect(value.stopped).toBe(0)
    await unchanged(value.root)
    expect(await present(marker(value.root))).toBe(false)
  })

  it("a backup that is gone is refused before anything is written", async () => {
    const value = await folder()
    await fs.unlink(value.backup)
    const result = await restoreDatabaseSnapshot(
      value.root,
      value.backup,
      value
    )
    expect(result.ok ? "" : result.message).toBe(
      "The copy of the previous database is missing, so it can't be restored."
    )
    expect(value.stopped).toBe(0)
    expect(await present(marker(value.root))).toBe(false)
  })

  it.each([
    ["moving an original", "rename", "gdl_conf.db-wal"],
    ["publishing the copy", "link", "gdl_conf.db"]
  ])("removes the record again when %s fails", async (_step, call, failing) => {
    const value = await folder()
    const real = (fs as any)[call]
    const files = {
      ...fs,
      [call]: async (from: string, to: string) => {
        if (path.basename(call === "rename" ? from : to) === failing)
          throw Object.assign(Error("disk trouble"), { code: "EIO" })
        return real(from, to)
      }
    } as unknown as typeof fs
    // The link probe is a link too; let it through.
    if (call === "link")
      (files as any).link = async (from: string, to: string) => {
        if (path.basename(to) === failing)
          throw Object.assign(Error("disk trouble"), { code: "EIO" })
        return real(from, to)
      }
    const result = await restoreDatabaseSnapshot(value.root, value.backup, {
      ...value,
      files
    })
    expect(result.ok).toBe(false)
    expect(result.ok ? "" : result.message).toContain("disk trouble")
    expect(result.ok ? "" : result.message).toContain(
      "check file permissions, then retry."
    )
    await unchanged(value.root)
    await assertDatabaseRestoreReady(value.root)
    expect(await present(marker(value.root))).toBe(false)
    expect(await fs.readFile(value.backup, "utf8")).toBe("stable copy")
    expect(await strays(value.root)).toEqual([])
  })

  it("a record that cannot be written stops the restore before anything moves", async () => {
    const value = await folder()
    const files = {
      ...fs,
      rename: async (from: string, to: string) => {
        if (path.basename(to) === "gdl_conf.restored.json")
          throw Object.assign(Error("no room"), { code: "ENOSPC" })
        return fs.rename(from, to)
      }
    } as typeof fs
    const result = await restoreDatabaseSnapshot(value.root, value.backup, {
      ...value,
      files
    })
    expect(result.ok ? "" : result.message).toContain("no room")
    expect(value.restarted).toBe(0)
    await unchanged(value.root)
    await assertDatabaseRestoreReady(value.root)
    expect(await present(marker(value.root))).toBe(false)
    expect(await strays(value.root)).toEqual([])
  })

  it("a staged copy that cannot be removed does not fail the restore", async () => {
    const value = await folder()
    const files = {
      ...fs,
      unlink: async (file: string) => {
        if (path.basename(file) === "snapshot-staged.db")
          throw Object.assign(Error("held open"), { code: "EBUSY" })
        return fs.unlink(file)
      }
    } as typeof fs
    const result = await restoreDatabaseSnapshot(value.root, value.backup, {
      ...value,
      files
    })
    expect(result).toMatchObject({ ok: true })
    expect(value.restarted).toBe(1)
    expect(
      await fs.readFile(path.join(value.root, "gdl_conf.db"), "utf8")
    ).toBe("stable copy")
    const bundle = result.ok ? result.recoveryPath : ""
    expect(await present(path.join(bundle, "snapshot-staged.db"))).toBe(true)
    await assertDatabaseRestoreReady(value.root)
  })

  it("an earlier record is replaced by the one of this restore", async () => {
    const value = await folder()
    await fs.writeFile(marker(value.root), '{"backup":"old"}')
    const result = await restoreDatabaseSnapshot(value.root, value.backup, {
      ...value,
      offer: { path: value.backup, takenAt: 5 }
    })
    expect(result).toMatchObject({ ok: true })
    expect(
      JSON.parse(await fs.readFile(marker(value.root), "utf8"))
    ).toMatchObject({ backup: "gdl_conf.backup-stable.db", takenAt: 5 })
  })
})

describe("only the backup the core offered", () => {
  const refusal = {
    ok: false,
    message: "This copy can't be restored. Restart GDLauncher and try again."
  }
  it("refuses another backup beside the runtime and changes nothing", async () => {
    const value = await folder()
    const beta = path.join(value.root, "gdl_conf.backup-beta.db")
    await fs.writeFile(beta, "beta copy")
    const before = (await fs.readdir(value.root)).sort()
    const result = await restoreDatabaseSnapshot(value.root, beta, value)
    expect(result).toEqual(refusal)
    expect(value.stopped).toBe(0)
    await unchanged(value.root)
    expect((await fs.readdir(value.root)).sort()).toEqual(before)
  })
  it("refuses every backup when the core offered none", async () => {
    const value = await folder()
    const before = (await fs.readdir(value.root)).sort()
    const result = await restoreDatabaseSnapshot(value.root, value.backup, {
      ...value,
      offer: undefined
    })
    expect(result).toEqual(refusal)
    expect(value.stopped).toBe(0)
    await unchanged(value.root)
    expect((await fs.readdir(value.root)).sort()).toEqual(before)
  })
  it("refuses an offer of a file in another folder, even with the same name", async () => {
    const value = await folder()
    const other = await fs.mkdtemp(path.join(os.tmpdir(), "gdl-other-"))
    const result = await restoreDatabaseSnapshot(value.root, value.backup, {
      ...value,
      offer: {
        path: path.join(other, "gdl_conf.backup-stable.db"),
        takenAt: TAKEN_AT
      }
    })
    expect(result).toEqual(refusal)
    expect(value.stopped).toBe(0)
    await unchanged(value.root)
  })
  it("restores the offered one, named through a link, with the offer's date whatever the file's", async () => {
    const value = await folder()
    await fs.utimes(value.backup, 1, 1)
    const linked = await fs.mkdtemp(path.join(os.tmpdir(), "gdl-link-"))
    const link = path.join(linked, "data")
    await fs.symlink(value.root, link, "junction")
    const result = await restoreDatabaseSnapshot(
      link,
      path.join(link, "gdl_conf.backup-stable.db"),
      value
    )
    expect(result).toMatchObject({ ok: true })
    expect(
      JSON.parse(await fs.readFile(marker(value.root), "utf8"))
    ).toMatchObject({ backup: "gdl_conf.backup-stable.db", takenAt: TAKEN_AT })
  })
  it("records the restore before the first original leaves its place", async () => {
    const value = await folder()
    const seen: unknown[] = []
    const files = {
      ...fs,
      rename: async (from: string, to: string) => {
        if (
          seen.length === 0 &&
          ["gdl_conf.db", "gdl_conf.db-wal", "gdl_conf.db-shm"].includes(
            path.basename(from)
          ) &&
          path
            .basename(path.dirname(to))
            .startsWith("gdl_conf.restore-originals-")
        )
          seen.push(
            JSON.parse(
              await fs.readFile(marker(value.root), "utf8").catch(() => "null")
            )
          )
        return fs.rename(from, to)
      }
    } as typeof fs
    const result = await restoreDatabaseSnapshot(value.root, value.backup, {
      ...value,
      files
    })
    expect(result).toMatchObject({ ok: true })
    expect(seen).toEqual([
      {
        backup: "gdl_conf.backup-stable.db",
        takenAt: TAKEN_AT,
        at: expect.any(Number)
      }
    ])
  })
})

describe("the record of an interrupted restore", () => {
  /** A restore that stopped once its originals were moved, as a crash leaves it. */
  async function interrupted() {
    const value = await folder()
    let calls = 0
    const files = {
      ...fs,
      // Fails the final rename, then putting back one original, so the
      // restore record stays.
      rename: async (from: string, to: string) => {
        if (path.basename(from) === "gdl_conf.db-shm" && calls++ > 0)
          throw Object.assign(Error("drive gone"), { code: "EIO" })
        return fs.rename(from, to)
      },
      link: async (from: string, to: string) => {
        if (["gdl_conf.db", "gdl_conf.db-shm"].includes(path.basename(to)))
          throw Object.assign(Error("drive gone"), { code: "EIO" })
        return fs.link(from, to)
      }
    } as unknown as typeof fs
    const result = await restoreDatabaseSnapshot(value.root, value.backup, {
      ...value,
      files
    })
    expect(result.ok ? "" : result.message).toContain("Recover Database")
    await expect(assertDatabaseRestoreReady(value.root)).rejects.toThrow()
    expect(await present(marker(value.root))).toBe(true)
    // Recover Database finishes the restore from it.
    expect(
      await present(path.join(result.recoveryPath!, "snapshot-staged.db"))
    ).toBe(true)
    return { value, bundle: result.recoveryPath! }
  }

  it("goes when Recover Database undoes the restore", async () => {
    const { value } = await interrupted()
    const result = await recoverInterruptedRestore(value.root, value)
    expect(result).toMatchObject({ ok: true, restored: false })
    await unchanged(value.root)
    await assertDatabaseRestoreReady(value.root)
    expect(await present(marker(value.root))).toBe(false)
  })

  it("stays when Recover Database finishes the restore", async () => {
    const { value, bundle } = await interrupted()
    // As far as the restore got before the stop: every original in the
    // bundle and the copy in place.
    for (const name of ["gdl_conf.db", "gdl_conf.db-wal"])
      await fs.rename(path.join(value.root, name), path.join(bundle, name))
    await fs.copyFile(
      path.join(bundle, "snapshot-staged.db"),
      path.join(value.root, "gdl_conf.db")
    )
    const result = await recoverInterruptedRestore(value.root, value)
    expect(result).toMatchObject({ ok: true, restored: true })
    expect(
      await fs.readFile(path.join(value.root, "gdl_conf.db"), "utf8")
    ).toBe("stable copy")
    expect(
      JSON.parse(await fs.readFile(marker(value.root), "utf8")).backup
    ).toBe("gdl_conf.backup-stable.db")
    expect((await fs.readdir(bundle)).sort()).toEqual([
      "gdl_conf.db",
      "gdl_conf.db-shm",
      "gdl_conf.db-wal"
    ])
  })

  it("goes when only the intent was written before the stop", async () => {
    const value = await folder()
    await fs.writeFile(path.join(value.root, ".gdl-db-restore.json"), "{")
    await fs.writeFile(marker(value.root), "{}")
    const result = await recoverInterruptedRestore(value.root, value)
    expect(result).toMatchObject({ ok: true, restored: false })
    expect(await present(marker(value.root))).toBe(false)
  })
})
