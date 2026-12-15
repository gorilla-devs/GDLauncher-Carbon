import type { addonTableFeatures } from "../../tableFeatures"
import { Switch, Tooltip, TooltipContent, TooltipTrigger } from "@gd/ui"
import { Show, JSX } from "solid-js"
import { useTransContext } from "@gd/i18n"
import { createColumnHelper } from "@tanstack/solid-table"

interface EnabledColumnConfig {
  onToggle: (row: any) => void
  scopeTitle?: (row: any) => string | undefined
  isDisabled?: () => boolean
  /** Renders no control for the row (`isDisabled` shows a greyed Switch instead). */
  isHidden?: (row: any) => boolean
  disabledTooltip?: JSX.Element
}

export const createEnabledColumn = (config: EnabledColumnConfig) => {
  const [t] = useTransContext()
  const columnHelper = createColumnHelper<typeof addonTableFeatures, any>()

  return columnHelper.accessor("enabled", {
    header: () => (
      <span class="hidden md:inline">{t("content:_trn_table.status")}</span>
    ),
    size: 100,
    cell: (props) => {
      const row = props.row.original
      if (config.isHidden?.(row)) return null
      return (
        <div class="hidden md:flex">
          <Show
            when={!config.isDisabled?.()}
            fallback={
              <Show
                when={config.disabledTooltip}
                fallback={<Switch checked={props.getValue()} disabled />}
              >
                <Tooltip>
                  <TooltipTrigger>
                    <Switch checked={props.getValue()} disabled />
                  </TooltipTrigger>
                  <TooltipContent>{config.disabledTooltip}</TooltipContent>
                </Tooltip>
              </Show>
            }
          >
            <div
              class="group"
              title={config.scopeTitle?.(row)}
              data-testid="mod-row-toggle"
              onMouseDown={(e) => e.stopPropagation()}
            >
              {/* The test id is on this div, not Switch: Switch's input is
                  zero-size, and this div hugs its clickable label. */}
              <Switch
                checked={row.enabled}
                onChange={() => config.onToggle(row)}
              />
            </div>
          </Show>
        </div>
      )
    }
  })
}
