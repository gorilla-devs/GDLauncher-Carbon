import type { addonTableFeatures } from "../../tableFeatures"
import { Tooltip, TooltipContent, TooltipTrigger } from "@gd/ui"
import { Show, JSX } from "solid-js"
import { Trans } from "@gd/i18n"
import { createColumnHelper } from "@tanstack/solid-table"
import { createDeleteGuard } from "@/utils/deleteGuard"

interface DeleteColumnConfig {
  onDelete: (row: any) => unknown
  label?: (row: any) => string | undefined
  isDisabled?: () => boolean
  disabledTooltip?: JSX.Element
}

export const createDeleteColumn = (config: DeleteColumnConfig) => {
  const columnHelper = createColumnHelper<typeof addonTableFeatures, any>()
  // Rows move up under the pointer after a delete.
  const deletes = createDeleteGuard()
  const remove = deletes.press((row: any) => config.onDelete(row))

  return columnHelper.display({
    id: "delete",
    header: "",
    size: 48,
    cell: (props) => {
      const row = props.row.original
      return (
        <div
          class="flex items-center justify-center"
          onMouseDown={(e) => e.stopPropagation()}
        >
          <Show
            when={!config.isDisabled?.()}
            fallback={
              <Show
                when={config.disabledTooltip}
                fallback={
                  <div class="i-hugeicons:delete-02 text-lightSlate-700 h-5 w-5 cursor-not-allowed" />
                }
              >
                <Tooltip>
                  <TooltipTrigger>
                    <div class="i-hugeicons:delete-02 text-lightSlate-700 h-5 w-5 cursor-not-allowed" />
                  </TooltipTrigger>
                  <TooltipContent>{config.disabledTooltip}</TooltipContent>
                </Tooltip>
              </Show>
            }
          >
            <Tooltip>
              <TooltipTrigger>
                <div
                  data-testid="mod-row-delete"
                  data-disabled={deletes.busy()}
                  class="i-hugeicons:delete-02 h-5 w-5 transition-colors"
                  classList={{
                    "text-lightSlate-700 cursor-not-allowed": deletes.busy(),
                    "text-lightSlate-500 cursor-pointer hover:text-red-400":
                      !deletes.busy()
                  }}
                  onClick={() => remove(row)}
                />
              </TooltipTrigger>
              <TooltipContent>
                <Show
                  when={config.label?.(row)}
                  fallback={<Trans key="content:_trn_delete_mod" />}
                >
                  {config.label?.(row)}
                </Show>
              </TooltipContent>
            </Tooltip>
          </Show>
        </div>
      )
    },
    enableSorting: false
  })
}
