export type TreeNode<T> =
  | { kind: "folder"; name: string; path: string; children: TreeNode<T>[] }
  | { kind: "file"; name: string; path: string; item: T }

interface Folder<T> {
  folders: Map<string, Folder<T>>
  files: TreeNode<T>[]
}

const byName = (a: { name: string }, b: { name: string }) =>
  a.name.localeCompare(b.name, undefined, { sensitivity: "base" })

/**
 * The items as a folder tree: folders first, then files, each sorted by
 * name. A folder that holds only one folder is shown joined with it
 * (`kubejs/server_scripts/recipes`), so deep paths take one row.
 */
export function buildTree<T>(
  items: readonly T[],
  pathOf: (item: T) => string
): TreeNode<T>[] {
  const root: Folder<T> = { folders: new Map(), files: [] }
  for (const item of items) {
    const parts = pathOf(item).split(/[\\/]/).filter(Boolean)
    const name = parts.pop()
    if (name === undefined) continue
    let folder = root
    for (const part of parts) {
      let next = folder.folders.get(part)
      if (!next) {
        next = { folders: new Map(), files: [] }
        folder.folders.set(part, next)
      }
      folder = next
    }
    folder.files.push({
      kind: "file",
      name,
      path: [...parts, name].join("/"),
      item
    })
  }
  return nodesOf(root, "")
}

function nodesOf<T>(folder: Folder<T>, prefix: string): TreeNode<T>[] {
  const folders = [...folder.folders].map(([name, inner]) => {
    let label = name
    let current = inner
    while (current.files.length === 0 && current.folders.size === 1) {
      const [[next, only]] = current.folders
      label = `${label}/${next}`
      current = only
    }
    const path = prefix ? `${prefix}/${label}` : label
    return {
      kind: "folder" as const,
      name: label,
      path,
      children: nodesOf(current, path)
    }
  })
  return [...folders.sort(byName), ...[...folder.files].sort(byName)]
}
