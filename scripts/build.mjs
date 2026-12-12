import { spawnSync } from "node:child_process"
import { realpathSync } from "node:fs"
import { fileURLToPath, pathToFileURL } from "node:url"

/**
 * Platform build driver. With `GDL_E2E` set, `build:<platform>` compiles in
 * the end-to-end hooks (the `e2e` cargo feature and the `GDL_E2E_BUILD`
 * define). Set `GDL_E2E`: the define alone gives a core without the feature.
 */

/**
 * Ordered per-platform steps. `cargo` entries build the core for one target
 * triple; `run` entries run a package.json script between them (mac runs its
 * `prepare-release:*` per architecture, before the next build overwrites the
 * shared output path).
 */
const TARGETS = {
  "linux-x64": {
    steps: [
      { cargo: "x86_64-unknown-linux-gnu" },
      { run: "prepare-release:linux-x64" }
    ],
    electron: "--x64 --linux"
  },
  "win-x64": {
    steps: [{ cargo: "x86_64-pc-windows-msvc" }],
    electron: "--x64 --win"
  },
  "mac-universal": {
    steps: [
      { cargo: "aarch64-apple-darwin" },
      { run: "prepare-release:mac-arm64" },
      { cargo: "x86_64-apple-darwin" },
      { run: "prepare-release:mac-x64" }
    ],
    electron: "--universal --mac"
  }
}

/** Absent, empty, `0` and `false` are all off; anything else is on. */
function isEnabled(value) {
  if (value === undefined || value === "") return false
  return value !== "0" && value.toLowerCase() !== "false"
}

/** @param {string | undefined} name
 * @param {Record<string, string | undefined>} env
 * @param {(command: string, options: import("node:child_process").SpawnSyncOptions) => {status?: number | null, error?: Error}} spawn
 * @param {{log(message: string): void}} output */
export function runBuild(name, env, spawn = spawnSync, output = console) {
  const target = TARGETS[name]
  if (!target) throw new Error(name ? `Unknown build target "${name}"` : "Missing build target")
  const e2e = isEnabled(env.GDL_E2E)
  const features = e2e ? " --features e2e" : ""
  function exec(command, extraEnv = {}) {
    output.log(`> ${command}`)
    const result = spawn(command, { stdio: "inherit", shell: true, env: { ...env, ...extraEnv } })
    if (result.error) throw result.error
    if (result.status !== 0) throw Object.assign(new Error(`Build step failed: ${command}`), { exitCode: result.status ?? 1 })
  }
  for (const step of target.steps) {
    if (step.cargo) exec(`cargo build -p carbon_app --release${features} --target ${step.cargo}`)
    else exec(`pnpm run ${step.run}`)
  }
  exec(`pnpm exec turbo run build --env-mode=loose --filter !@gd/website -- ${target.electron} -- --release`,
    { GDL_E2E_BUILD: String(e2e) })
}

/**
 * Whether `argv1` names the module at `moduleUrl`, compared as real paths:
 * through a symlink or a Windows junction `process.argv[1]` differs from the
 * loaded module's path.
 * @param {string} argv1
 * @param {string} moduleUrl
 */
function isEntryPoint(argv1, moduleUrl) {
  try {
    return realpathSync(argv1) === realpathSync(fileURLToPath(moduleUrl))
  } catch {
    return moduleUrl === pathToFileURL(argv1).href
  }
}

if (process.argv[1] && isEntryPoint(process.argv[1], import.meta.url)) {
  try { runBuild(process.argv[2], process.env) }
  catch (error) { console.error(error.message); process.exit(error.exitCode ?? 1) }
}
