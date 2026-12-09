import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const TEMPLATE = path.join(
  import.meta.dirname,
  "../../../build/linux-after-remove.tpl"
)

describe.skipIf(process.platform !== "linux")(
  "the deb and rpm remove script",
  () => {
    let folder: string
    let calls: string

    /** Runs the script as the package manager would, with `args`, and returns the commands it ran. */
    const remove = (...args: string[]): string[] => {
      const script = path.join(folder, "after-remove")
      fs.writeFileSync(
        script,
        fs
          .readFileSync(TEMPLATE, "utf8")
          .replaceAll("${executable}", "gdlauncher")
          .replaceAll("${sanitizedProductName}", "GDLauncher"),
        { mode: 0o755 }
      )
      fs.writeFileSync(calls, "")
      execFileSync(script, args, {
        env: { ...process.env, PATH: `${folder}/tools:${process.env.PATH}` }
      })
      return fs.readFileSync(calls, "utf8").split("\n").filter(Boolean)
    }

    beforeEach(() => {
      folder = fs.mkdtempSync(path.join(os.tmpdir(), "gdl after-remove-"))
      calls = path.join(folder, "calls")
      fs.mkdirSync(path.join(folder, "tools"))
      fs.writeFileSync(
        path.join(folder, "tools", "update-alternatives"),
        `#!/bin/bash\necho "update-alternatives $*" >> '${calls}'\n`,
        { mode: 0o755 }
      )
    })
    afterEach(() => fs.rmSync(folder, { recursive: true, force: true }))

    it("leaves the command alone when the package is updated", () => {
      expect(remove("1")).toEqual([]) // rpm, after the new package installed
      expect(remove("2")).toEqual([])
      expect(remove("upgrade", "2.0.42")).toEqual([]) // deb
      expect(remove("failed-upgrade", "2.0.42")).toEqual([])
    })

    it("removes the command and the one builds up to 2.0.40 left when the package is removed", () => {
      const removed = [
        "update-alternatives --remove gdlauncher /opt/GDLauncher/gdlauncher",
        "update-alternatives --remove @gddesktop /opt/GDLauncher/@gddesktop"
      ]
      expect(remove("0")).toEqual(removed) // rpm
      expect(remove("remove")).toEqual(removed) // deb
      expect(remove("purge")).toEqual(removed)
    })
  }
)
