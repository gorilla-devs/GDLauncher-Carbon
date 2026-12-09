import { describe, expect, it } from "vitest"
import { DebUpdater, RpmUpdater } from "electron-updater"
import { passwordDismissed, systemPackageInstall } from "./systemPackageInstall"

const app = {
  isPackaged: true,
  version: "2.0.50",
  name: "GDLauncher",
  appUpdateConfigPath: "/synthetic-unused",
  userDataPath: "/synthetic-unused",
  relaunch() {
    throw Error("An install that keeps GDLauncher running must not restart it")
  },
  quit() {
    throw Error("An install that keeps GDLauncher running must not quit it")
  }
}
/**
 * The library's own deb or rpm updater with an update downloaded, on a system
 * whose graphical password prompt is pkexec. `prompt` answers each prompt: it
 * returns for a typed password and throws pkexec's exit for anything else.
 */
function packaged(
  Updater: typeof DebUpdater | typeof RpmUpdater,
  prompt: (command: string) => void
) {
  const updater = new (Updater as any)(undefined, app)
  const prompts: string[] = []
  const errors: Error[] = []
  updater.logger = null
  updater.on("error", (error: Error) => errors.push(error))
  updater.isRunningAsRoot = () => false
  updater.downloadedUpdateHelper = {
    file: "/synthetic/GDLauncher__2.0.51__linux__x64.pkg",
    downloadedFileInfo: { isAdminRightsRequired: false }
  }
  updater.spawnSyncLog = (command: string, args: string[] = []) => {
    if (command === "command") {
      // `command -v <tool>`: which tools this system has.
      if (["pkexec", "dpkg", "apt-get", "dnf"].includes(args[1])) return ""
      throw Error(`Command command exited with code 1`)
    }
    const asked = args.at(-1)!
    prompts.push(asked)
    prompt(asked)
    return ""
  }
  return { updater, prompts, errors }
}
const exit = (code: number) => {
  throw Error(`Command pkexec exited with code ${code}`)
}

describe("installing a deb or rpm update while GDLauncher runs", () => {
  it("installs the downloaded package and says it went through", () => {
    const f = packaged(DebUpdater, () => {})
    expect(systemPackageInstall(f.updater)!.install()).toBe(true)
    expect(f.prompts).toEqual([
      "'dpkg -i /synthetic/GDLauncher__2.0.51__linux__x64.pkg'"
    ])
    expect(f.errors).toEqual([])
  })
  it("installs an rpm through the system's package manager", () => {
    const f = packaged(RpmUpdater, () => {})
    expect(systemPackageInstall(f.updater)!.install()).toBe(true)
    expect(f.prompts).toEqual([
      "'dnf install --nogpgcheck -y /synthetic/GDLauncher__2.0.51__linux__x64.pkg'"
    ])
  })
  it("asks for the password once when it is refused", () => {
    // The library answers a failed dpkg with apt-get, behind a prompt of its
    // own: a person who closed the first prompt would get a second one.
    const f = packaged(DebUpdater, () => exit(126))
    expect(systemPackageInstall(f.updater)!.install()).toBe(false)
    expect(f.prompts).toHaveLength(1)
    expect(f.errors.map((error) => error.message)).toEqual([
      "Command pkexec exited with code 126"
    ])
  })
  it("still repairs a package that dpkg itself could not install", () => {
    const f = packaged(DebUpdater, (command) => {
      if (command.includes("dpkg"))
        throw Error("Command pkexec exited with code 1")
    })
    expect(systemPackageInstall(f.updater)!.install()).toBe(true)
    expect(f.prompts).toEqual([
      "'dpkg -i /synthetic/GDLauncher__2.0.51__linux__x64.pkg'",
      "'apt-get install -f -y'"
    ])
  })
  it("asks again on the next try, and when GDLauncher quits", () => {
    let refuse = true
    const f = packaged(DebUpdater, () => {
      if (refuse) exit(127)
    })
    const install = systemPackageInstall(f.updater)!
    expect(install.install()).toBe(false)
    refuse = false
    // The library's install on quit, which a refused install must not block.
    expect(f.updater.install(true, false)).toBe(true)
    expect(f.prompts).toHaveLength(2)
  })
  it("installs a later update after one that went through", () => {
    const f = packaged(DebUpdater, () => {})
    const install = systemPackageInstall(f.updater)!
    expect(install.install()).toBe(true)
    expect(install.install()).toBe(true)
    expect(f.prompts).toHaveLength(2)
  })
  it("is not offered by an updater that installs another way", () => {
    expect(
      systemPackageInstall({ quitAndInstall() {}, install: () => true })
    ).toBeUndefined()
  })
})

describe("a password prompt the user closed", () => {
  it("is pkexec's exit 126 and nothing else", () => {
    expect(
      passwordDismissed(Error("Command pkexec exited with code 126"))
    ).toBe(true)
    // Not authorized, a wrong password, or no prompt to show at all.
    expect(
      passwordDismissed(Error("Command pkexec exited with code 127"))
    ).toBe(false)
    expect(passwordDismissed(Error("Command pkexec exited with code 1"))).toBe(
      false
    )
    expect(passwordDismissed("Command pkexec exited with code 126")).toBe(false)
    expect(passwordDismissed(null)).toBe(false)
  })
})
