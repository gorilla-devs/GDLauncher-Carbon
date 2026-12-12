export interface CoreArgsOptions {
  runtimePath: string
  baseApi?: string | null
  e2eAuthBase?: string | null
  e2eEntitlementKey?: string | null
}

/** Same as `EXIT_WITH_LAUNCHER_ARG` in crates/carbon_app/src/launcher.rs. */
export const EXIT_WITH_LAUNCHER_ARG = "--exit_with_launcher"

/**
 * The argv for the core module. The e2e overrides are always passed: a core
 * built without the `e2e` cargo feature ignores them.
 */
export function buildCoreModuleArgs(opts: CoreArgsOptions): string[] {
  const args = ["--runtime_path", opts.runtimePath]

  if (opts.baseApi) {
    args.push("--base_api", opts.baseApi)
  }

  if (opts.e2eAuthBase) {
    args.push("--e2e_auth_base", opts.e2eAuthBase)
  }

  if (opts.e2eEntitlementKey) {
    args.push("--e2e_entitlement_key", opts.e2eEntitlementKey)
  }

  // The core shuts down when the pipe on its standard input closes, which on
  // unix is the only thing that ends it after a launcher crash or kill. Last,
  // so it is never read as the value of the argument before it.
  args.push(EXIT_WITH_LAUNCHER_ARG)

  return args
}
