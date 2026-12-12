export interface Installation {
  platform: NodeJS.Platform
  arch: string
  format: "zip" | "appimage" | "deb" | "rpm" | "exe" | "dmg" | null
}
export interface ResolvedArtifact {
  url: URL
  info: { url: string }
}
/** The artifact matching this installation; none when missing or ambiguous. */
export function selectUpdateArtifact(
  files: ResolvedArtifact[],
  installation: Installation
): string | null {
  if (!installation.format) return null
  const platform = { win32: "win", darwin: "mac", linux: "linux" }[
    installation.platform as "win32" | "darwin" | "linux"
  ]
  const matches = files.filter((file) => {
    const name = decodeURIComponent(file.url.pathname).toLowerCase()
    if (!name.endsWith(`.${installation.format}`)) return false
    // Artifact names encode __OS__ARCH; a channel may list other architectures,
    // so never take the first entry.
    const identity = /__(win|mac|linux)__(x64|arm64|universal)\./.exec(name)
    if (!identity) return false
    return (
      identity[1] === platform &&
      (identity[2] === installation.arch ||
        (installation.platform === "darwin" && identity[2] === "universal"))
    )
  })
  const urls = [...new Set(matches.map((file) => file.url.href))]
  return urls.length === 1 ? urls[0] : null
}
