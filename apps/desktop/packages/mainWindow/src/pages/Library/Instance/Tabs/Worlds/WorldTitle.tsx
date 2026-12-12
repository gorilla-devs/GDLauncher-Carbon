import type { FEWorld } from "@gd/core_module/bindings"
import {
  JSX,
  Show,
  createEffect,
  createMemo,
  createSignal,
  on,
  onCleanup
} from "solid-js"
import { Trans } from "@gd/i18n"
import { worldLabel } from "@/utils/worldLabel"
import { renameTo } from "@/utils/instanceName"
import type { ChangesBlocked } from "@/pages/Library/shared/addons/components/ChangesBlocked"
import IconAction from "./IconAction"

export interface WorldTitleProps {
  world: FEWorld
  blocked: ChangesBlocked
  /** Why it cannot be renamed now, when `blocked` does not say. */
  reason?: JSX.Element
  /** Throws when the rename was refused. */
  onRename: (_name: string) => Promise<void>
}

/** The world's name (with the folder beneath when they differ) and its inline rename. */
const WorldTitle = (props: WorldTitleProps) => {
  const label = () => worldLabel(props.world)
  // An unreadable name cannot be replaced.
  const unreadable = () =>
    props.world.identity === null || props.world.title === null
  const renameDisabled = () =>
    !!props.blocked || unreadable() || props.reason !== undefined

  // Kept per folder, so a running rename stays with its own world.
  const folder = createMemo(() => props.world.name)
  const [editingFor, setEditingFor] = createSignal<string>()
  const [savingFor, setSavingFor] = createSignal<ReadonlySet<string>>(new Set())
  const editing = () => editingFor() === folder()
  const saving = () => savingFor().has(folder())
  const markSaving = (name: string, value: boolean) =>
    setSavingFor((previous) => {
      const next = new Set(previous)
      if (value) next.add(name)
      else next.delete(name)
      return next
    })
  const [draft, setDraft] = createSignal("")
  let box: HTMLDivElement | undefined
  let input: HTMLInputElement | undefined

  const close = () => setEditingFor(undefined)
  const start = () => {
    setDraft(label())
    setEditingFor(folder())
    input?.focus()
    input?.select()
  }
  const save = async () => {
    const renamed = folder()
    if (saving()) return
    const name = renameTo(draft(), label())
    if (name === null) return close()
    markSaving(renamed, true)
    try {
      await props.onRename(name)
      if (editingFor() === renamed) close()
    } catch {
      // The global handler shows the refusal; the typed name stays.
    } finally {
      markSaving(renamed, false)
    }
  }
  const cancel = () => {
    if (!saving()) close()
  }

  // Close the field when the world can no longer be renamed, unless saving.
  createEffect(() => {
    if (editing() && renameDisabled() && !saving()) close()
  })

  // Another world opens with the field closed.
  createEffect(on(folder, close, { defer: true }))

  createEffect(() => {
    if (!editing()) return
    const outside = (event: MouseEvent) => {
      if (!box?.contains(event.target as Node)) cancel()
    }
    document.addEventListener("mousedown", outside)
    onCleanup(() => document.removeEventListener("mousedown", outside))
  })

  return (
    <div class="flex min-w-0 flex-1 flex-col">
      <Show
        when={editing()}
        fallback={
          <div class="flex min-w-0 items-center gap-2">
            <span
              data-testid="world-title"
              class="text-lightSlate-50 truncate font-medium"
            >
              {label()}
            </span>
            <IconAction
              testId="world-rename"
              icon="i-hugeicons:pencil-edit-01"
              label={<Trans key="content:_trn_worlds.rename" />}
              onClick={start}
              disabled={renameDisabled()}
              blocked={props.blocked}
              reason={
                unreadable() ? (
                  <Trans key="content:_trn_worlds.unreadable" />
                ) : (
                  props.reason
                )
              }
            />
          </div>
        }
      >
        <div ref={box} class="flex min-w-0 items-center gap-2">
          <input
            ref={input}
            data-testid="world-rename-input"
            class="border-darkSlate-600 bg-darkSlate-700 text-lightSlate-50 focus:border-primary-500 box-border h-6 min-w-0 flex-1 rounded-md border border-solid px-1 text-base font-medium leading-6 outline-none disabled:opacity-50"
            maxLength={64}
            value={draft()}
            disabled={saving()}
            onInput={(event) => setDraft(event.currentTarget.value)}
            on:keydown={(event) => {
              // An Enter that confirms an IME composition is part of typing.
              if (event.isComposing || event.keyCode === 229) return
              if (event.key === "Enter") {
                event.preventDefault()
                void save()
              } else if (event.key === "Escape") {
                // Close only the field, not the page around it.
                event.preventDefault()
                event.stopPropagation()
                cancel()
              }
            }}
          />
          <div
            data-testid="world-rename-save"
            data-disabled={saving()}
            class="i-hugeicons:tick-02 h-5 w-5 shrink-0 transition-colors"
            classList={{
              "text-lightSlate-700 cursor-not-allowed": saving(),
              "text-lightSlate-500 cursor-pointer hover:text-green-500":
                !saving()
            }}
            onClick={() => void save()}
          />
          <div
            data-testid="world-rename-cancel"
            data-disabled={saving()}
            class="i-hugeicons:cancel-01 h-5 w-5 shrink-0 transition-colors"
            classList={{
              "text-lightSlate-700 cursor-not-allowed": saving(),
              "text-lightSlate-500 cursor-pointer hover:text-red-500": !saving()
            }}
            onClick={cancel}
          />
        </div>
      </Show>
      <Show when={label() !== props.world.name}>
        <span
          data-testid="world-folder"
          class="text-lightSlate-700 truncate text-xs"
        >
          {props.world.name}
        </span>
      </Show>
    </div>
  )
}

export default WorldTitle
