import { describe, expect, it } from "vitest"
import { buildTree, type TreeNode } from "./fileTree"

const outline = <T>(nodes: TreeNode<T>[], depth = 0): string[] =>
  nodes.flatMap((node) =>
    node.kind === "folder"
      ? [
          `${"  ".repeat(depth)}${node.name}/`,
          ...outline(node.children, depth + 1)
        ]
      : [`${"  ".repeat(depth)}${node.name}`]
  )

describe("buildTree", () => {
  it("puts folders before files and sorts each by name", () => {
    const tree = buildTree(
      ["/options.txt", "/mods/b.jar", "/config/x.toml", "/mods/A.jar"],
      (path) => path
    )
    expect(outline(tree)).toEqual([
      "config/",
      "  x.toml",
      "mods/",
      "  A.jar",
      "  b.jar",
      "options.txt"
    ])
  })

  it("joins a chain of folders that hold only one folder each", () => {
    const tree = buildTree(
      [
        "kubejs/server_scripts/recipes/mekanism.js",
        "config/ftbquests/quests/chapters/start.snbt",
        "config/jei/jei-client.ini"
      ],
      (path) => path
    )
    expect(outline(tree)).toEqual([
      "config/",
      "  ftbquests/quests/chapters/",
      "    start.snbt",
      "  jei/",
      "    jei-client.ini",
      "kubejs/server_scripts/recipes/",
      "  mekanism.js"
    ])
  })

  it("keeps each file's item and full path", () => {
    const [folder] = buildTree(
      [{ path: "/mods/a.jar", size: 3 }],
      (f) => f.path
    )
    expect(folder.kind === "folder" && folder.path).toBe("mods")
    const [file] = folder.kind === "folder" ? folder.children : []
    expect(file).toEqual({
      kind: "file",
      name: "a.jar",
      path: "mods/a.jar",
      item: { path: "/mods/a.jar", size: 3 }
    })
  })

  it("reads Windows separators as folders", () => {
    const tree = buildTree(["mods\\a.jar"], (path) => path)
    expect(outline(tree)).toEqual(["mods/", "  a.jar"])
  })
})
