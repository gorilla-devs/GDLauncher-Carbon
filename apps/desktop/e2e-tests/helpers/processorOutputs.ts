/**
 * The library files a Forge/NeoForge install's client processors must have
 * produced, computed from the loader's version JSON (a port of the core's
 * `required_files`).
 */

import path from "node:path"

/** Mirrors `daedalus::modded::Processor`. Field names are untouched by any
 *  `serde(rename_all)` on that struct, so this reads the cached JSON as-is. */
export interface Processor {
  jar: string
  classpath: string[]
  args: string[]
  outputs?: Record<string, string>
  sides?: string[]
}

/** Mirrors `daedalus::modded::SidedDataEntry`. */
export interface SidedDataEntry {
  client: string
  server: string
}

export interface RequiredLibrary {
  /** Relative to `<runtimePath>/libraries`, as `verifyLibrariesPresent`
   *  takes it. */
  relativePath: string
  /** Expected SHA-1 (lowercase hex) when the metadata declares one. Unused
   *  here; kept to match the Rust `RequiredFile`. */
  expectedSha1?: string
}

function isMavenRef(s: string): boolean {
  return s.startsWith("[") && s.endsWith("]")
}

/**
 * Finds `{KEY}` tokens, including ones embedded in longer strings such as
 * `{ROOT}/libraries/`. Mirrors `processor_outputs.rs`'s `data_keys_in`.
 */
function dataKeysIn(s: string): string[] {
  const keys: string[] = []
  let rest = s
  for (;;) {
    const start = rest.indexOf("{")
    if (start === -1) break
    const end = rest.indexOf("}", start + 1)
    if (end === -1) break
    keys.push(rest.slice(start + 1, end))
    rest = rest.slice(end + 1)
  }
  return keys
}

/**
 * SHA data entries are single-quoted 40-char hex literals, e.g.
 * `'de86b035d2da0f78940796bb95c39a932ed84834'`. Mirrors
 * `processor_outputs.rs`'s `strip_sha_literal`, which trims every leading
 * and trailing quote, not just one.
 */
function stripShaLiteral(s: string): string | undefined {
  let start = 0
  let end = s.length
  while (start < end && s[start] === "'") start++
  while (end > start && s[end - 1] === "'") end--
  const trimmed = s.slice(start, end)
  if (trimmed.length === 40 && /^[0-9a-fA-F]+$/.test(trimmed)) {
    return trimmed.toLowerCase()
  }
  return undefined
}

/** Mirrors the side filter in `execute_processors`: no `sides` means every
 *  side, otherwise the list must contain "client". */
function runsOnClient(processor: Processor): boolean {
  return !processor.sides || processor.sides.includes("client")
}

interface GradleSpecifier {
  package: string
  artifact: string
  identifier?: string
  version: string
  extension: string
}

/**
 * Mirrors `daedalus`'s `impl FromStr for GradleSpecifier`
 * (`pkg:artifact:version[:identifier][-identifier...][@ext]`). Returns
 * `undefined` without at least package:artifact:version, where the Rust
 * parser returns `Err`.
 */
function parseGradleSpecifier(specifier: string): GradleSpecifier | undefined {
  const atParts = specifier.split("@")
  const namePart = atParts[0]
  const extension = atParts.length > 1 ? atParts[1] : "jar"
  if (extension === "") return undefined

  const nameItems = namePart.split(":")
  const pkg = nameItems[0]
  const artifact = nameItems[1]
  const version = nameItems[2]
  if (!pkg || artifact === undefined || version === undefined) return undefined

  const remaining = nameItems.slice(3)
  const identifier = remaining.length > 0 ? remaining.join("-") : undefined

  return { package: pkg, artifact, identifier, version, extension }
}

/** Mirrors `GradleSpecifier::filename`. */
function gradleSpecifierFilename(spec: GradleSpecifier): string {
  return spec.identifier
    ? `${spec.artifact}-${spec.version}-${spec.identifier}.${spec.extension}`
    : `${spec.artifact}-${spec.version}.${spec.extension}`
}

/** Mirrors `GradleSpecifier::into_path`: package dots become path segments. */
function gradleSpecifierToPath(spec: GradleSpecifier): string {
  return path.join(
    ...spec.package.split("."),
    spec.artifact,
    spec.version,
    gradleSpecifierFilename(spec)
  )
}

/**
 * Resolves a `[group:artifact:version...]`-bracketed maven reference to a
 * path relative to `libraries/`. Mirrors `resolve_ref` in
 * `processor_outputs.rs`, without the `libraries/` prefix.
 */
function resolveRef(mavenRef: string): string | undefined {
  if (!isMavenRef(mavenRef)) return undefined
  const inner = mavenRef.slice(1, -1)
  return mavenCoordinateToPath(inner)
}

/**
 * Resolves a bare maven coordinate such as a `Library.name`
 * (`"net.fabricmc:fabric-loader:0.15.6"`) to a path relative to `libraries/`.
 * The core derives the same path for libraries that give a maven `url` instead
 * of `downloads.artifact.path`, as every Fabric and Quilt library does.
 */
export function mavenCoordinateToPath(coordinate: string): string | undefined {
  const spec = parseGradleSpecifier(coordinate)
  return spec ? gradleSpecifierToPath(spec) : undefined
}

function upsert(
  out: RequiredLibrary[],
  relativePath: string,
  expectedSha1: string | undefined
): void {
  const existing = out.find((f) => f.relativePath === relativePath)
  if (existing) {
    if (existing.expectedSha1 === undefined)
      existing.expectedSha1 = expectedSha1
  } else {
    out.push({ relativePath, expectedSha1 })
  }
}

/**
 * Port of `required_files` in `processor_outputs.rs`: resolves every
 * client-side processor's args and outputs against `data` and returns the
 * library paths (relative to `libraries/`) the install must have produced.
 * Without `data`, only direct maven refs resolve, as with `None` in Rust.
 */
export function requiredLibraryPaths(
  processors: Processor[],
  data?: Record<string, SidedDataEntry>
): RequiredLibrary[] {
  const out: RequiredLibrary[] = []

  const dataRefPath = (key: string): string | undefined => {
    const entry = data?.[key]
    return entry ? resolveRef(entry.client) : undefined
  }
  const dataSha = (key: string): string | undefined => {
    const entry = data?.[key]
    return entry ? stripShaLiteral(entry.client) : undefined
  }

  for (const processor of processors.filter(runsOnClient)) {
    for (const arg of processor.args) {
      if (isMavenRef(arg)) {
        const p = resolveRef(arg)
        if (p) upsert(out, p, undefined)
        continue
      }
      for (const key of dataKeysIn(arg)) {
        const p = dataRefPath(key)
        if (p) upsert(out, p, dataSha(`${key}_SHA`))
      }
    }

    if (processor.outputs) {
      for (const [outKey, outVal] of Object.entries(processor.outputs)) {
        let declaredSha: string | undefined
        if (isMavenRef(outVal)) {
          declaredSha = undefined
        } else {
          declaredSha = stripShaLiteral(outVal)
          if (declaredSha === undefined) {
            for (const key of dataKeysIn(outVal)) {
              const sha = dataSha(key)
              if (sha !== undefined) {
                declaredSha = sha
                break
              }
            }
          }
        }

        if (isMavenRef(outKey)) {
          const p = resolveRef(outKey)
          if (p) upsert(out, p, declaredSha)
        } else {
          for (const key of dataKeysIn(outKey)) {
            const p = dataRefPath(key)
            if (p) {
              const sha = declaredSha ?? dataSha(`${key}_SHA`)
              upsert(out, p, sha)
            }
          }
        }
      }
    }
  }

  return out
}
