import { isSupportedProtocol } from "./protocolQueue"

/**
 * The arguments for restarting a launcher started with `argv`, without the
 * deep links that are not `pending` any more (the App acted on them). Null
 * when nothing is left out.
 */
export function relaunchArgs(
  argv: readonly string[],
  pending: readonly string[]
) {
  const args = argv.slice(1)
  const kept = args.filter(
    (arg) => !isSupportedProtocol(arg) || pending.includes(arg)
  )
  return kept.length === args.length ? null : kept
}

/**
 * Makes app.relaunch() without options leave out the links relaunchArgs drops.
 * Electron restarts with this process's argv, and main queues every link in
 * argv on start, so each restart (also electron-updater's after a deb or rpm
 * install) would open the starting link again.
 */
export function relaunchWithoutHandledLinks(
  app: { relaunch(options?: { args?: string[]; execPath?: string }): void },
  argv: () => readonly string[],
  pending: () => readonly string[]
) {
  const relaunch = app.relaunch.bind(app)
  app.relaunch = (options) => {
    if (options) return relaunch(options)
    const args = relaunchArgs(argv(), pending())
    if (args) relaunch({ args })
    else relaunch()
  }
}
