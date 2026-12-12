/**
 * "config/jei/jei-client.ini" is "jei-client.ini" in "config/jei". A file in
 * the game folder itself has an empty folder.
 */
export function splitPath(path: string): { name: string; folder: string } {
  const cut = path.lastIndexOf("/")
  return cut < 0
    ? { name: path, folder: "" }
    : { name: path.slice(cut + 1), folder: path.slice(0, cut) }
}

/** Files still the player's: those the core could not replace and those not asked for. */
export function remaining(
  files: readonly string[],
  results: readonly { path: string; error: string | null }[]
): string[] {
  const replaced = new Set(
    results.filter((result) => result.error === null).map(({ path }) => path)
  )
  return files.filter((path) => !replaced.has(path))
}
