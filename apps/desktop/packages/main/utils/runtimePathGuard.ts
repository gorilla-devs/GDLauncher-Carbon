import os from "os"
import path from "path"

/** Whether `child` is `parent` itself or nested under it. */
export function isPathInside(
  child: string,
  parent: string,
  api = path
): boolean {
  const rel = api.relative(parent, child)
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(".." + api.sep) && !api.isAbsolute(rel))
  )
}

export interface RuntimePathContext {
  homePath?: string
  installationRoots?: string[]
  // Only supplied after filesystem/mount validation by the main process.
  validatedRemovableMount?: string
  /**
   * The target is the resolved form of a path that already passed this guard.
   * Windows resolves a folder on a mapped network drive (Z:\GDL) to its share
   * (\\server\share\GDL), which is then checked like any other folder. Only
   * the main process sets this, never the renderer.
   */
  resolved?: boolean
  /**
   * The data folder used when none was chosen. A snapshot build keeps it
   * beside its executable (getPatchedUserData in index.ts), so it is never
   * refused for lying inside the installation. Only the main process sets
   * this, and only in snapshot builds.
   */
  defaultRuntimePath?: string
}

/** Why a folder cannot be the data folder; Settings names each one. */
export type RuntimeTargetRefusal =
  | "not_absolute"
  | "network_path"
  | "filesystem_root"
  | "nested"
  | "install_overlap"
  | "system_dir"
  | "removable_not_mounted"
  | "not_a_folder"
  | "not_writable"
  // Holds files, and nothing that says it is a launcher's data folder.
  | "has_other_files"

export class RuntimeTargetError extends Error {
  constructor(
    readonly reason: RuntimeTargetRefusal,
    message: string,
    options?: { cause?: unknown }
  ) {
    super(message, options)
    this.name = "RuntimeTargetError"
  }
}

// \\server\share\..., but not the verbatim (\\?\) or device (\\.\) forms.
const uncShare = /^[\\/]{2}[^\\/?.][^\\/]*[\\/][^\\/]+/

/**
 * The main process check for a data folder move target. `changeRuntimePath`
 * copies into the target and then deletes the old folder, so a bad target loses
 * data; the renderer's `validateRuntimePath` only advises. A move may go
 * anywhere, so this refuses dangerous places instead of allowing a list.
 * `platform` is a parameter so tests can run the win32 branch on any host.
 */
export function assertSafeRuntimeTarget(
  target: string,
  currentRuntimePath: string | null = null,
  platform: NodeJS.Platform = process.platform,
  context: RuntimePathContext = {}
): void {
  const api = platform === "win32" ? path.win32 : path.posix
  const inside = (child: string, parent: string) =>
    isPathInside(child, parent, api)
  // Verbatim (\\?\), device (\\.\) and UNC paths start with two separators.
  // path.relative across different roots returns an absolute path, so the
  // containment checks below would miss them: refuse them all. Only the
  // resolved form of a mapped drive (a share path) passes, and it compares
  // like any other path.
  if (
    platform === "win32" &&
    /^[\\/]{2}/.test(target) &&
    !(context.resolved && uncShare.test(target))
  ) {
    throw new RuntimeTargetError(
      "network_path",
      "Runtime path may not be a network or verbatim (\\\\-prefixed) path"
    )
  }

  // Canonicalize separators and `.`/`..` segments through win32 rules before
  // any further comparison, so the checks below see the same string a real
  // Windows filesystem call would resolve.
  const normalizedTarget =
    platform === "win32" ? path.win32.normalize(target) : target

  if (!api.isAbsolute(normalizedTarget)) {
    throw new RuntimeTargetError(
      "not_absolute",
      `Runtime path must be absolute: ${target}`
    )
  }

  const resolved = api.resolve(normalizedTarget)

  // A filesystem/drive root (its own parent).
  if (api.dirname(resolved) === resolved) {
    throw new RuntimeTargetError(
      "filesystem_root",
      `Refusing to use a filesystem root as the runtime path: ${target}`
    )
  }

  // Nesting with the current runtime in either direction would copy a directory
  // into itself, or delete a parent of the source.
  if (currentRuntimePath) {
    const current = api.resolve(currentRuntimePath)
    if (inside(resolved, current) || inside(current, resolved)) {
      throw new RuntimeTargetError(
        "nested",
        `Runtime path may not nest with the current runtime: ${target}`
      )
    }
  }

  const fallback =
    context.defaultRuntimePath && api.resolve(context.defaultRuntimePath)
  // The same folder: each inside the other, which on Windows ignores case.
  const isDefault =
    !!fallback && inside(resolved, fallback) && inside(fallback, resolved)
  // Anything under the user's home is allowed; otherwise reject known system
  // directories (and their descendants).
  for (const root of context.installationRoots ?? []) {
    const installed = api.resolve(root)
    if (
      (!isDefault && inside(resolved, installed)) ||
      inside(installed, resolved)
    ) {
      throw new RuntimeTargetError(
        "install_overlap",
        `Runtime path may not overlap the application installation: ${target}`
      )
    }
  }
  const mount = context.validatedRemovableMount
  if (
    platform === "linux" &&
    mount &&
    mount !== "/run/media" &&
    inside(mount, "/run/media") &&
    resolved !== api.resolve(mount) &&
    inside(resolved, mount)
  )
    return
  const home = api.resolve(context.homePath ?? os.homedir())
  if (inside(resolved, home)) {
    return
  }

  const systemDirs =
    platform === "win32"
      ? [
          process.env.SystemRoot,
          process.env.windir,
          process.env.ProgramFiles,
          process.env["ProgramFiles(x86)"],
          process.env.ProgramData,
          "C:\\Windows",
          "C:\\Program Files",
          "C:\\Program Files (x86)",
          "C:\\ProgramData"
        ]
      : platform === "darwin"
        ? [
            "/System",
            "/Library",
            "/usr",
            "/bin",
            "/sbin",
            "/etc",
            "/Applications"
          ]
        : [
            "/usr",
            "/bin",
            "/sbin",
            "/etc",
            "/lib",
            "/lib64",
            "/boot",
            "/dev",
            "/proc",
            "/sys",
            "/run"
          ]

  for (const dir of systemDirs) {
    if (!dir) continue
    const resolvedDir = api.resolve(dir)
    if (resolved === resolvedDir || inside(resolved, resolvedDir)) {
      throw new RuntimeTargetError(
        "system_dir",
        `Refusing to use a system directory as the runtime path: ${target}`
      )
    }
  }
}
