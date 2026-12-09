/**
 * Isolated electron-updater 6.8.3 adaptation for a deb or rpm install, whose
 * update the system's package manager installs after asking for an
 * administrator password. None of the members below is a public API:
 * `install` runs the package manager at once and synchronously,
 * `quitAndInstallCalled` is what stops it running twice, `doInstall` is one
 * install, and every prompt goes through `runCommandWithSudoIfNeeded`.
 */
interface PackageUpdater {
  install(silent: boolean, run: boolean): boolean
  quitAndInstallCalled: boolean
  doInstall(options: unknown): boolean
  runCommandWithSudoIfNeeded(command: string[]): string
}

const PKEXEC_EXIT = /^Command pkexec exited with code (\d+)$/
const pkexecExit = (error: unknown) =>
  error instanceof Error ? PKEXEC_EXIT.exec(error.message)?.[1] : undefined

/** pkexec could not be authorized: the prompt was closed (126), or the
 *  password was wrong or nothing could show a prompt (127). */
const passwordRefused = (error: unknown): error is Error =>
  ["126", "127"].includes(pkexecExit(error) ?? "")

/** The user closed the password prompt: a choice, not a failure. */
export const passwordDismissed = (error: unknown) => pkexecExit(error) === "126"

/**
 * The install of the downloaded package while GDLauncher keeps running, or
 * undefined for an updater that is not the library's deb or rpm one.
 *
 * It also makes one install ask for the password once: the library answers a
 * failed dpkg with apt-get behind a second prompt, also when dpkg never ran
 * because the first prompt was refused.
 */
export function systemPackageInstall(updater: unknown) {
  const source = updater as Partial<PackageUpdater>
  if (
    typeof source.install !== "function" ||
    typeof source.doInstall !== "function" ||
    typeof source.runCommandWithSudoIfNeeded !== "function"
  )
    return undefined
  const packaged = source as PackageUpdater
  const doInstall = packaged.doInstall.bind(packaged)
  const run = packaged.runCommandWithSudoIfNeeded.bind(packaged)
  let refusal: Error | undefined
  packaged.doInstall = (options) => {
    refusal = undefined
    return doInstall(options)
  }
  packaged.runCommandWithSudoIfNeeded = (command) => {
    if (refusal) throw refusal
    try {
      return run(command)
    } catch (error) {
      if (passwordRefused(error)) refusal = error
      throw error
    }
  }
  return {
    /**
     * Installs the package now. False when it did not go through, which the
     * updater has reported as its error by then. Blocks until the package
     * manager is done, the password prompt included.
     */
    install(): boolean {
      // An install that went through earlier must not stop a later update's.
      packaged.quitAndInstallCalled = false
      const installed = packaged.install(true, false)
      // Left set, a failed install would also keep the one on quit from running.
      if (!installed) packaged.quitAndInstallCalled = false
      return installed
    }
  }
}
