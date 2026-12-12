/**
 * Finding and stopping processes the harnesses spawned. A running game
 * outlives the launcher, so teardown has to stop it.
 *
 * Everything here is best-effort: a failure reports "found nothing" rather
 * than throwing, so a caller leaves the process alone.
 */

import { execSync } from "node:child_process"
import nodeFs from "node:fs"
import path from "node:path"

/**
 * The env var `launchApp` sets on every spawned app/core process to point it
 * at its own runtime path. Everything they spawn, the game JVM included,
 * inherits it.
 */
const RUNTIME_PATH_ENV_VAR = "GDL_RUNTIME_PATH"

/**
 * Pids whose command line contains `needle`. Empty on no match.
 *
 * Case-insensitive on Windows, where the needle travels by environment so a
 * path containing quotes cannot change what runs.
 */
export function pidsMatching(needle: string): number[] {
  if (process.platform === "win32") {
    try {
      return execSync(
        "powershell -NoProfile -NonInteractive -Command " +
          '"Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and ' +
          "$_.CommandLine.ToLower().Contains($env:GDL_PID_NEEDLE.ToLower()) } | " +
          'ForEach-Object { $_.ProcessId }"',
        {
          encoding: "utf8",
          env: { ...process.env, GDL_PID_NEEDLE: needle }
        }
      )
        .split("\n")
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isInteger(n) && n > 0)
    } catch {
      return []
    }
  }

  try {
    return execSync(`pgrep -f ${JSON.stringify(needle)}`, { encoding: "utf8" })
      .split("\n")
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isInteger(n) && n > 0)
  } catch {
    // pgrep exits 1 with no output when nothing matches.
    return []
  }
}

/**
 * Best-effort check, through `ps e`, that `pid` runs with `GDL_RUNTIME_PATH`
 * set to `runtimePath` (the app and core get it by environment, not argv).
 */
export function pidRuntimePathMatches(
  pid: number,
  runtimePath: string
): boolean {
  try {
    const output = execSync(`ps e -ww -p ${pid}`, { encoding: "utf8" })
    return output.includes(`${RUNTIME_PATH_ENV_VAR}=${runtimePath}`)
  } catch {
    return false
  }
}

/**
 * Signal `0` only checks that `pid` exists. `ESRCH` means gone; any other
 * error (such as `EPERM`) means alive.
 */
export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH"
  }
}

/**
 * The processes running each of `binaryPaths`, with start and CPU time, for a
 * failure message. A launcher an earlier test left running (one started by
 * `app.relaunch()`, which Playwright does not own) shows up here, and its CPU
 * time says whether it is keeping the machine busy. Never throws.
 */
export function describeLauncherProcesses(binaryPaths: string[]): string {
  try {
    if (process.platform === "win32") {
      // CSV columns include "CPU Time" and "Window Title".
      return binaryPaths
        .map((binaryPath) =>
          execSync(
            `tasklist /V /FO CSV /FI "IMAGENAME eq ${path.basename(binaryPath)}"`,
            { encoding: "utf8", timeout: 30_000 }
          ).trim()
        )
        .join("\n")
    }
    // `pgrep -f` also matches the shell that ran it, gone by now.
    const pids = [...new Set(binaryPaths.flatMap(pidsMatching))].filter(
      isPidAlive
    )
    if (pids.length === 0) return "(none)"
    return execSync(
      `ps -ww -o pid,ppid,lstart,time,args -p ${pids.join(",")}`,
      { encoding: "utf8", timeout: 30_000 }
    ).trim()
  } catch (error) {
    return `(could not list them: ${(error as Error).message})`
  }
}

/**
 * Kills `pid` and its descendants (off Windows, its process group). A core
 * left running keeps Electron's stdout open, and Playwright's teardown waits
 * on it until its timeout.
 */
export function killProcessTree(pid: number): void {
  if (process.platform === "win32") {
    try {
      execSync(`taskkill /PID ${pid} /T /F`, { stdio: "ignore" })
    } catch {
      // Already gone, or never ours.
    }
    return
  }
  try {
    process.kill(-pid, "SIGKILL")
  } catch {
    // Not a group leader, or the group is already gone.
  }
  try {
    process.kill(pid, "SIGKILL")
  } catch {
    // Already gone, or never ours.
  }
}

/** `PID_FILE_NAME` in `managers/instance/mod.rs`. */
const PID_FILE_NAME = ".gdl_instance.pid"

/** The full command line `pid` is running, or null when it cannot be read. */
function commandLineOf(pid: number): string | null {
  try {
    if (process.platform === "win32") {
      // Filtered by WMI: `Where-Object` in PowerShell walks every process and
      // is too slow on a busy runner.
      return (
        execSync(
          "powershell -NoProfile -NonInteractive -Command " +
            "\"Get-CimInstance Win32_Process -Filter ('ProcessId = ' + " +
            '$env:GDL_PID) | ForEach-Object { $_.CommandLine }"',
          { encoding: "utf8", env: { ...process.env, GDL_PID: String(pid) } }
        ).trim() || null
      )
    }

    return (
      execSync(`ps -p ${pid} -o args=`, { encoding: "utf8" }).trim() || null
    )
  } catch {
    return null
  }
}

/**
 * Whether `pid` is still the process a pidfile under `runtimePath` recorded.
 *
 * Every run has its own temp runtime path, so finding it in the process's
 * command line is enough; the launcher itself checks start times instead.
 * Both spellings from `pathSpellings` are tried.
 */
export function pidBelongsToRun(pid: number, runtimePath: string): boolean {
  const command = commandLineOf(pid)
  if (!command) {
    return false
  }

  return pathSpellings(runtimePath).some((spelling) =>
    process.platform === "win32"
      ? command.toLowerCase().includes(spelling.toLowerCase())
      : command.includes(spelling)
  )
}

/** `runtimePath` as given and, when it exists and differs, in its canonical
 *  form: `realpathSync.native` expands every short (8.3) component on
 *  Windows and follows macOS's temp symlink into `/private`. */
export function pathSpellings(
  runtimePath: string,
  realpath: (p: string) => string = (p) => nodeFs.realpathSync.native(p)
): string[] {
  try {
    const canonical = realpath(runtimePath)
    return canonical === runtimePath ? [runtimePath] : [runtimePath, canonical]
  } catch {
    // Already gone: the path as given is all there is to match.
    return [runtimePath]
  }
}

/** Pids recorded by every instance pidfile under `runtimePath`. */
function recordedGamePids(runtimePath: string): number[] {
  const instancesDir = path.join(runtimePath, "instances")

  let entries: string[]
  try {
    entries = nodeFs.readdirSync(instancesDir)
  } catch {
    return []
  }

  return entries
    .map((entry) => path.join(instancesDir, entry, PID_FILE_NAME))
    .flatMap((pidFile) => {
      try {
        const pid = Number(
          nodeFs.readFileSync(pidFile, "utf8").split("\n")[0].trim()
        )
        return Number.isInteger(pid) && pid > 0 ? [pid] : []
      } catch {
        return []
      }
    })
}

/** Kills the game JVMs recorded in pidfiles under `runtimePath` that still
 *  belong to this run, returning the pids killed. */
export function killGameProcesses(runtimePath: string): number[] {
  const killed: number[] = []

  for (const pid of recordedGamePids(runtimePath)) {
    if (!isPidAlive(pid)) continue
    if (!pidBelongsToRun(pid, runtimePath)) continue

    try {
      process.kill(pid, "SIGKILL")
      killed.push(pid)
    } catch {
      // Raced away between the liveness probe and here; nothing to do.
    }
  }

  return killed
}
