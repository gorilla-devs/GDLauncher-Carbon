/**
 * electron-updater 6.8.3 internals used for deb and rpm installs, none of them
 * public API: `install` runs the package manager synchronously,
 * `quitAndInstallCalled` stops a second run, and every password prompt goes
 * through `runCommandWithSudoIfNeeded`.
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

/** pkexec was not authorized: prompt closed (126), or wrong password or no prompt available (127). */
const passwordRefused = (error: unknown): error is Error =>
  ["126", "127"].includes(pkexecExit(error) ?? "")

/** The user closed the password prompt: a choice, not a failure. */
export const passwordDismissed = (error: unknown) => pkexecExit(error) === "126"

/**
 * Installs the downloaded package while GDLauncher runs; undefined for other
 * updaters. Asks for the password once: the library would retry a failed dpkg
 * with apt-get behind a second prompt, even after the first was refused.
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
     * Blocks until the package manager is done. False when it failed, which
     * the updater has already reported.
     */
    install(): boolean {
      // An earlier successful install must not block a later update's.
      packaged.quitAndInstallCalled = false
      const installed = packaged.install(true, false)
      // Left set, a failed install would also block the install on quit.
      if (!installed) packaged.quitAndInstallCalled = false
      return installed
    }
  }
}
