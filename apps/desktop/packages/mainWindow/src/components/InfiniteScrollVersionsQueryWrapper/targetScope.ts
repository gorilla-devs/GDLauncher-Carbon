import type { FEUnifiedSearchType } from "@gd/core_module/bindings"
import { compatibleLoaders } from "../../utils/modLoaders"
import {
  instanceInstallIsDatapack,
  type SearchedType
} from "../../utils/worldTarget"

/**
 * `undefined` on a field means "no filter" (e.g. a page opened outside any
 * target). A scope not yet known is `TargetScope | undefined` instead.
 */
export interface TargetScope {
  modLoaderType: string | null | undefined
  gameVersion: string | null | undefined
}

/**
 * How the selected target scopes an addon's versions: "loader" by game
 * version and loader; "gameOnly" by game version (resource packs, shaders,
 * worlds, datapacks); "none" for modpacks, which install as a new target.
 */
export type ScopeMode = "loader" | "gameOnly" | "none"

const LOADERLESS_TYPES: readonly FEUnifiedSearchType[] = [
  "resourcePack",
  "shader",
  "world",
  "datapack"
]

export function scopeMode(type: FEUnifiedSearchType | undefined): ScopeMode {
  if (type === "modpack") return "none"
  return type && LOADERLESS_TYPES.includes(type) ? "gameOnly" : "loader"
}

/**
 * Missing means unknown: an instance whose modpack is still installing has no
 * game version, a vanilla one no loader.
 */
export interface TargetFacts {
  loader?: string | null
  gameVersion?: string | null
}

/**
 * The loaders and game versions the platform lists for the project. Missing
 * or empty means unknown, never "supports nothing".
 */
export interface AddonSupport {
  loaders?: readonly string[]
  gameVersions?: readonly string[]
}

const known = (list: readonly string[] | undefined) =>
  list && list.length > 0 ? list : undefined

const sameList = (
  a: readonly string[] | undefined,
  b: readonly string[] | undefined
) => {
  const x = known(a),
    y = known(b)
  if (!x || !y) return x === y
  return x.length === y.length && x.every((value, i) => value === y[i])
}

/** The project query returns new arrays on every refetch. */
export const sameAddonSupport = (a: AddonSupport, b: AddonSupport) =>
  sameList(a.loaders, b.loaders) && sameList(a.gameVersions, b.gameVersions)

/**
 * The filters a target's version list opens with: its game version and loader,
 * adjusted to what the addon declares.
 *
 * - A loader the target also runs stands in when the addon has no builds for
 *   its own (Fabric on Quilt, Forge on NeoForge 1.20.1).
 * - An instance drops a loader or version the addon declares nothing for.
 * - A server keeps both, since it can only run matching versions.
 * - `intoWorld` and data pack installs list datapack versions only.
 *
 * Unknown target values filter nothing.
 */
export function targetDefaults(
  kind: "none" | "instance" | "server",
  mode: ScopeMode,
  facts: TargetFacts,
  support: AddonSupport,
  searched: SearchedType,
  intoWorld = false
): TargetScope {
  if (kind === "none" || mode === "none") {
    return { modLoaderType: undefined, gameVersion: undefined }
  }
  const lenient = kind === "instance"
  const gameVersion = facts.gameVersion || undefined

  let modLoaderType: string | undefined
  const loader = mode === "loader" ? facts.loader || undefined : undefined
  const declared = known(support.loaders)?.map((value) => value.toLowerCase())
  const datapackBuilds =
    intoWorld ||
    (kind === "instance" &&
      instanceInstallIsDatapack(
        { loaders: declared },
        { modloader: facts.loader, mc_version: facts.gameVersion },
        searched
      ))
  if (datapackBuilds && declared?.includes("datapack")) {
    modLoaderType = "datapack"
  } else if (loader) {
    const runnable = compatibleLoaders(loader, gameVersion)
    const pick = declared
      ? runnable.find((value) => declared.includes(value.toLowerCase()))
      : loader
    // Modrinth types a datapack project "mod" and tags its datapack versions
    // "datapack". Those run on any server.
    const strict = declared?.includes("datapack") ? "datapack" : loader
    modLoaderType = pick ?? (lenient ? undefined : strict)
  }

  const versions = known(support.gameVersions)
  const versionDeclared =
    !gameVersion || !versions || versions.includes(gameVersion)

  return {
    modLoaderType,
    gameVersion: versionDeclared || !lenient ? gameVersion : undefined
  }
}

/**
 * Treats every "no filter" spelling as one: `undefined` here, `null` from
 * `versionsDefaultQuery` and `ExploreVersionsNavbar`.
 */
export const sameFilter = (
  a: string | null | undefined,
  b: string | null | undefined
) => (a ?? null) === (b ?? null)

export const sameScope = (a: TargetScope, b: TargetScope) =>
  sameFilter(a.modLoaderType, b.modLoaderType) &&
  sameFilter(a.gameVersion, b.gameVersion)
