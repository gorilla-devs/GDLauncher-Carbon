import { createSignal, For, type JSX, Show } from "solid-js"
import type { TreeNode } from "./fileTree"

/** One line of a file: what leads it (an icon or a tick box), its trailing note. */
export interface FileRow {
  lead?: JSX.Element
  note?: JSX.Element
  testId?: string
  /** Shown on hover: the path as the core gave it. */
  title?: string
}

const row =
  "grid h-6.5 shrink-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-3 rounded pr-2 text-xs"

/**
 * A folder tree of one line per file. Folders start open unless
 * `startClosed`, and the name of a file too long for its line is cut short,
 * with the whole path on hover.
 */
export function FileTree<T>(props: {
  nodes: TreeNode<T>[]
  file: (item: T) => FileRow
  startClosed?: boolean
  depth?: number
}) {
  const depth = () => props.depth ?? 0
  const indent = () => `${depth() * 16 + 4}px`
  return (
    <For each={props.nodes}>
      {(node) =>
        node.kind === "folder" ? (
          <Folder
            node={node}
            file={props.file}
            startClosed={props.startClosed}
            depth={depth()}
          />
        ) : (
          (() => {
            const look = props.file(node.item)
            return (
              <div
                class={`${row} text-lightSlate-300 hover:bg-darkSlate-800`}
                style={{ "padding-left": indent() }}
                data-testid={look.testId}
              >
                <div class="flex min-w-0 items-center gap-2">
                  <span class="flex h-4 w-4 shrink-0 items-center justify-center">
                    {look.lead}
                  </span>
                  <span class="truncate" title={look.title ?? node.path}>
                    {node.name}
                  </span>
                </div>
                <span
                  class="text-lightSlate-400 whitespace-nowrap"
                  data-file-note
                >
                  {look.note}
                </span>
              </div>
            )
          })()
        )
      }
    </For>
  )
}

function Folder<T>(props: {
  node: Extract<TreeNode<T>, { kind: "folder" }>
  file: (item: T) => FileRow
  startClosed?: boolean
  depth: number
}) {
  const [open, setOpen] = createSignal(!props.startClosed)
  return (
    <>
      <button
        type="button"
        class={`${row} text-lightSlate-200 hover:bg-darkSlate-800 focus-visible:outline-primary-500 w-full cursor-pointer border-0 bg-transparent text-left font-medium focus-visible:outline`}
        style={{ "padding-left": `${props.depth * 16 + 4}px` }}
        aria-expanded={open()}
        title={props.node.path}
        onClick={() => setOpen((value) => !value)}
      >
        <span class="flex min-w-0 items-center gap-2">
          <span
            aria-hidden="true"
            class="i-hugeicons:arrow-right-01 text-darkSlate-50 h-4 w-4 shrink-0 transition-transform"
            classList={{ "rotate-90": open() }}
          />
          <span
            aria-hidden="true"
            class="i-hugeicons:folder-01 text-darkSlate-50 h-4 w-4 shrink-0"
          />
          <span class="truncate">{props.node.name}</span>
        </span>
      </button>
      <Show when={open()}>
        <FileTree
          nodes={props.node.children}
          file={props.file}
          startClosed={props.startClosed}
          depth={props.depth + 1}
        />
      </Show>
    </>
  )
}
