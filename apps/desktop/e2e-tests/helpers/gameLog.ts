/**
 * Reads the per-launch game log, `<instance_root>/logs/<timestamp>.log`. It
 * mixes log4j XML events with plain lines (the core's preamble, raw JVM
 * output, and loaders that leave the XML layout mid-launch); both are read.
 */

import fs from "node:fs"
import path from "node:path"
import { expect, test, type TestInfo } from "@playwright/test"

/**
 * Skips a test that needs the game window on a machine CI marks with
 * `E2E_NO_OPENGL` (GitHub's Mac runners have no GPU). Call it first.
 */
export function skipWithoutOpenGL(): void {
  test.skip(
    !!process.env.E2E_NO_OPENGL,
    "this machine has no OpenGL (E2E_NO_OPENGL), so Minecraft can't open its window"
  )
}

/** One complete log4j event, from its start tag to its end tag. */
const EVENT_RE = /<log4j:Event\b[\s\S]*?<\/log4j:Event>/g

/** One event's message payload, including multi-line ones: the launcher
 *  pretty-prints Rust structs across a dozen lines inside a single event. */
const EVENT_MESSAGE_RE =
  /<log4j:Message><!\[CDATA\[([\s\S]*?)\]\]><\/log4j:Message>/

/**
 * Startup-log markers that corroborate a launch. Their wording varies across
 * Minecraft releases, so the check is a quorum, not all of them.
 */
export const LAUNCH_MARKERS: RegExp[] = [
  /Setting user:/,
  /LWJGL/,
  /Sound engine started/i,
  /Reloading ResourceManager/,
  /atlas/i
]

/** How many of `LAUNCH_MARKERS` must appear, below the pool size so one
 *  stale marker does not matter. */
export const LAUNCH_MARKER_QUORUM = 3

/**
 * Signatures that mean the JVM itself died, not something the game recovered
 * from. Kept narrow: every launch under the mock account logs auth and
 * Realms failures, so matching "error" or "failed" would always fail.
 */
const FATAL_SIGNATURES: RegExp[] = [
  /Exception in thread "main"/,
  /A fatal error has been detected by the Java Runtime/,
  /Could not (?:find or )?load main class/
]

/**
 * Driver messages meaning the machine gives the game no OpenGL context (not a
 * launcher failure). Add a signature only from a real log.
 */
const GRAPHICS_UNAVAILABLE_SIGNATURES: RegExp[] = [
  /WGL: The driver does not appear to support OpenGL/,
  /NSGL: Failed to find a suitable pixel format/,
  // The JVM's fatal-error banner, printed raw, naming the Windows OpenGL
  // driver as the crashing frame. A Fabric pack crashed this way inside
  // `GL.createCapabilities` without logging a WGL message first.
  /^# C {2}\[opengl32\.dll\+0x[0-9a-f]+\]/
]

/**
 * Set by CI (`all_os.yml`) on the GitHub runners that have no OpenGL driver
 * (macOS), where no game can open its window. Unset everywhere else.
 */
const NO_OPENGL_DECLARED = process.env.GDL_E2E_NO_OPENGL === "1"

/**
 * Set by CI (`all_os.yml`) on the runners where games get a software OpenGL
 * driver (Linux, and Windows through Mesa). There a log naming no driver means
 * that setup broke, so the test fails instead of skipping: otherwise a broken
 * install would quietly turn back into skips.
 */
const OPENGL_REQUIRED = process.env.GDL_E2E_REQUIRE_OPENGL === "1"

/** Logged as Minecraft starts its window system, just before the window. */
const WINDOW_STARTING = "Backend library: LWJGL version"

/** Logged only once the window is open: the later `LAUNCH_MARKERS`. */
const WINDOW_OPENED: RegExp[] = [
  /Sound engine started/i,
  /Reloading ResourceManager/,
  /atlas/i
]

/** The first log line naming a missing OpenGL driver, or `undefined`. */
export function findGraphicsUnavailable(
  messages: string[]
): string | undefined {
  for (const message of messages) {
    const line = message
      .split("\n")
      .find((l) => GRAPHICS_UNAVAILABLE_SIGNATURES.some((s) => s.test(l)))
    if (line !== undefined) return line.trim()
  }
  return undefined
}

/**
 * On a machine declared to have no OpenGL, the window-system line of a game
 * that stopped before its window opened (some macOS packs name no driver).
 */
export function findStopOpeningWindow(
  messages: string[],
  noOpenGl: boolean
): string | undefined {
  if (!noOpenGl) return undefined
  if (messages.some((m) => WINDOW_OPENED.some((marker) => marker.test(m))))
    return undefined
  // Only a message that begins with Minecraft's own line counts: a crash
  // report printed raw repeats it, indented, in its System Details, and a
  // game that crashed before its window must still fail rather than skip.
  return messages.find((m) => m.startsWith(WINDOW_STARTING))
}

/**
 * What a dead or quiet game's log means for the test: `skip` when it shows no
 * usable OpenGL, `fail` instead where `openGlRequired` is declared (the setup
 * broke), `undefined` when the caller's own assertions decide.
 */
export function judgeGraphicsUnavailable(
  text: string,
  { noOpenGl, openGlRequired }: { noOpenGl: boolean; openGlRequired: boolean }
): { outcome: "skip" | "fail"; reason: string } | undefined {
  // Forge can repeat its console prompt until the launcher caps the log.
  // Report the missing display before expanding millions of prompt lines.
  if (text.includes("glfwGetPrimaryMonitor failed.")) {
    return {
      outcome: "fail",
      reason:
        "Forge could not find a primary monitor. Run the game on a desktop."
    }
  }
  const messages = parseLogMessages(text)
  // The raw text last: it also holds the parts of an event other than its
  // message, such as a logged exception.
  const line = findGraphicsUnavailable([...messages, text])
  if (line !== undefined && openGlRequired) {
    return {
      outcome: "fail",
      reason:
        "the game found no OpenGL driver it can use, on a machine CI set up " +
        "to give games one (GDL_E2E_REQUIRE_OPENGL): check that setup in " +
        `all_os.yml. Game log: ${line}`
    }
  }
  if (line !== undefined) {
    return {
      outcome: "skip",
      reason:
        "this machine has no OpenGL driver the game can use, so its startup " +
        `cannot be observed here. Game log: ${line}`
    }
  }
  const windowLine = findStopOpeningWindow(messages, noOpenGl)
  if (windowLine !== undefined) {
    return {
      outcome: "skip",
      reason:
        "this machine has no OpenGL driver (GDL_E2E_NO_OPENGL) and the game " +
        `stopped opening its window, after: ${windowLine}`
    }
  }
  return undefined
}

/**
 * Applies `judgeGraphicsUnavailable` to the newest log under `logsDir`, for a
 * game that died or went quiet. `GDL_E2E_REQUIRE_OPENGL` turns a skip into a fail.
 */
export function skipIfGraphicsUnavailable(logsDir: string): void {
  const logFile = newestLogFile(logsDir)
  const text =
    logFile && fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8") : ""
  const verdict = judgeGraphicsUnavailable(text, {
    noOpenGl: NO_OPENGL_DECLARED,
    openGlRequired: OPENGL_REQUIRED
  })
  if (verdict?.outcome === "fail") throw new Error(verdict.reason)
  test.skip(verdict?.outcome === "skip", verdict?.reason)
}

/** Every event's message, and every non-blank line outside events, in file
 *  order. Plain lines keep their leading whitespace (see
 *  `findStopOpeningWindow`). */
export function parseLogMessages(raw: string): string[] {
  const messages: string[] = []
  let plainStart = 0
  for (const event of raw.matchAll(EVENT_RE)) {
    appendPlainLines(messages, raw.slice(plainStart, event.index))
    const message = EVENT_MESSAGE_RE.exec(event[0])
    if (message) messages.push(message[1])
    plainStart = event.index + event[0].length
  }
  appendPlainLines(messages, raw.slice(plainStart))
  return messages
}

function appendPlainLines(messages: string[], text: string): void {
  for (const line of text.split(/\r?\n/)) {
    if (line.trim()) messages.push(line)
  }
}

/**
 * How many of `markers` matched at least one message. Counts distinct
 * markers, so one chatty subsystem cannot reach quorum alone.
 */
export function countMatchedMarkers(
  messages: string[],
  markers: RegExp[]
): number {
  return markers.filter((marker) => messages.some((m) => marker.test(m))).length
}

/** The first fatal signature found, or `undefined` if the log holds none. */
export function findFatalSignature(messages: string[]): string | undefined {
  for (const message of messages) {
    if (FATAL_SIGNATURES.some((signature) => signature.test(message))) {
      return message
    }
  }
  return undefined
}

/** `<instance_root>/logs`, where the core writes per-launch game logs. */
export function instanceLogsDir(
  runtimePath: string,
  shortpath: string
): string {
  return path.join(runtimePath, "instances", shortpath, "logs")
}

/**
 * The newest log file in `logsDir`, or `undefined` before the launcher has
 * created one. Names are `YYYY-MM-DD_HH-MM-SS`, so lexical order is
 * chronological order.
 */
export function newestLogFile(logsDir: string): string | undefined {
  if (!fs.existsSync(logsDir)) return undefined
  const entries = fs.readdirSync(logsDir).sort()
  if (entries.length === 0) return undefined
  return path.join(logsDir, entries[entries.length - 1])
}

/** Size in bytes, or 0 when the file does not exist yet. */
export function logSize(logFile: string | undefined): number {
  if (!logFile || !fs.existsSync(logFile)) return 0
  return fs.statSync(logFile).size
}

/** Every message currently in `logFile`. */
export function readLogMessages(logFile: string | undefined): string[] {
  if (!logFile || !fs.existsSync(logFile)) return []
  return parseLogMessages(fs.readFileSync(logFile, "utf8"))
}

/**
 * How long the client gets to write its first log output after Play. Long,
 * because a cold instance resolves Java and assets first.
 */
const LOG_FIRST_OUTPUT_TIMEOUT = 180_000

/** How long to wait for the game log to stop growing once it has started. */
const LOG_QUIESCENCE_TIMEOUT = 240_000

/** How long the log must hold steady. Long enough to clear the pauses
 *  between startup phases (texture stitching under software GL), short of
 *  the test budget. */
const LOG_QUIESCENCE_HOLD_MS = 20_000

/** Poll interval for log growth. */
const LOG_QUIESCENCE_POLL_MS = 2_000

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Waits for the newest game log to grow and then stop growing while the
 * process stays alive. Stillness counts only once `LAUNCH_MARKER_QUORUM`
 * markers are in, so a long pause mid-load is not taken for the menu.
 */
export async function waitForLogQuiescence(
  logsDir: string,
  isAlive: () => boolean
): Promise<void> {
  await expect
    .poll(() => logSize(newestLogFile(logsDir)), {
      timeout: LOG_FIRST_OUTPUT_TIMEOUT,
      message:
        `no game log appeared under ${logsDir} after launch — the client ` +
        "produced no output at all"
    })
    .toBeGreaterThan(0)

  const deadline = Date.now() + LOG_QUIESCENCE_TIMEOUT
  let lastSize = -1
  let steadySince = Date.now()

  while (Date.now() < deadline) {
    const size = logSize(newestLogFile(logsDir))
    if (size !== lastSize) {
      lastSize = size
      steadySince = Date.now()
    } else if (
      Date.now() - steadySince >= LOG_QUIESCENCE_HOLD_MS &&
      // Quiet alone can be a pause mid-load (Forge's early loading can stay
      // silent past the hold), so it only counts once the markers show the
      // startup reached the menu.
      countMatchedMarkers(
        readLogMessages(newestLogFile(logsDir)),
        LAUNCH_MARKERS
      ) >= LAUNCH_MARKER_QUORUM
    ) {
      break
    }

    // Checked every poll: a dead client will not log again, so waiting on
    // would only burn the timeout.
    if (!isAlive()) skipIfGraphicsUnavailable(logsDir)
    expect(
      isAlive(),
      "the game exited during the startup-log observation"
    ).toBe(true)

    await sleep(LOG_QUIESCENCE_POLL_MS)
  }

  // A client that went quiet because it has no window to open is not one
  // whose startup can be judged by the callers' marker quorum.
  skipIfGraphicsUnavailable(logsDir)

  expect(
    Date.now() - steadySince,
    `the game log under ${logsDir} never stopped growing within ` +
      `${LOG_QUIESCENCE_TIMEOUT}ms — startup output did not become quiet`
  ).toBeGreaterThanOrEqual(LOG_QUIESCENCE_HOLD_MS)
}

/**
 * Attaches the game's own per-launch log to the report on a failing run.
 * `stopHarness` deletes the runtime path, logs included, so this is the only
 * copy left afterwards.
 */
export async function attachGameLogOnFailure(
  testInfo: TestInfo,
  runtimePath: string,
  shortpathToAttach: string | undefined,
  /** As `attachCoreLogOnFailure`'s: whether the test failed, for a caller
   *  inside the test body, where `testInfo.status` still reads passed. */
  failed?: boolean
): Promise<void> {
  if (!(failed ?? testInfo.status !== testInfo.expectedStatus)) return
  if (!shortpathToAttach) return

  const logFile = newestLogFile(instanceLogsDir(runtimePath, shortpathToAttach))
  if (!logFile) return

  await testInfo
    .attach("game-log", { path: logFile, contentType: "text/plain" })
    .catch(() => {})
}
