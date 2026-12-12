/**
 * The modpacks this suite installs, pinned. Kept out of the specs because
 * importing from a spec re-registers that spec's tests.
 *
 * Modrinth: `remarkably` (`MNW3LUwK`), Fabric 1.20.1 like the shared
 * instance, small, and plain OpenGL so it launches on CI:
 *
 *   NEW 1.15.11  25 mods  28.4 MiB   9 overrides (8 config)
 *   MID 1.15.9   24 mods  28.1 MiB   9 overrides (8 config)
 *   OLD 1.13     27 mods  25.6 MiB  12 overrides (11 config)
 *
 *   MID -> NEW: +4 / -5 / =20  (a small bump)
 *   MID -> OLD: +16 / -13 / =11 (a large jump)
 *
 * If one of these 404s, re-pin all three and re-measure the deltas.
 *
 * CurseForge: `boosted-fps` (`520990`), file `4713831` (1.20.1,
 * `fabric-0.14.21`, 20 mods, 20 overrides). `MODPACK_CF_QUERY` uses the pack's
 * subtitle because "boosted fps" alone ranks a sibling pack first.
 */

export const MODPACK_MR_PROJECT = "MNW3LUwK"
export const MODPACK_MR_SLUG = "remarkably"
/** Search text that reaches the pack from the in-app search page. */
export const MODPACK_MR_QUERY = "remarkably"

/** 1.15.11, the upgrade target. */
export const MODPACK_MR_V_NEW = "eGIPjEwN"
/** 1.15.9, where `modpackLifecycle.spec.ts` starts. */
export const MODPACK_MR_V_MID = "8QjqOzvP"
/** 1.13, the downgrade target. */
export const MODPACK_MR_V_OLD = "PVccZjDs"

export const MODPACK_CF_PROJECT = "520990"
/** 1.2.0, the version change target and the only file
 *  `modpackInstall.spec.ts` installs. */
export const MODPACK_CF_FILE = "4713831"
/**
 * 1.1.9, the version `modpackCurseforgeVersion.spec.ts` upgrades from: mods
 * +7 / -6 / =13, overrides +2 / -2, and 6 shared override paths change bytes.
 */
export const MODPACK_CF_FILE_OLD = "4595849"
export const MODPACK_CF_QUERY = "boosted fps performance optimized"
