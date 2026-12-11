import { Show } from "solid-js"
import { Button } from "@gd/ui"
import { Trans } from "@gd/i18n"
import { PlaceholderGorilla } from "@/components/PlaceholderGorilla"
import { TextLink } from "@/components/TextLink"

interface NoAddonsProps {
  onAddAddons: () => void
  /** Add-ons are installed, but the search or the type filters hide them. */
  hidden?: boolean
  /** Given while a search is typed. */
  onClearSearch?: () => void
}

export const NoAddons = (props: NoAddonsProps) => {
  return (
    <div
      data-gdl="addons.empty"
      class="min-h-90 flex h-full w-full flex-col items-center justify-center gap-8 text-center"
    >
      <Show
        when={props.hidden}
        fallback={
          <>
            <div class="flex flex-col items-center gap-4">
              <PlaceholderGorilla
                size={10}
                variant="Curious Gorilla - Holding Puzzle Piece"
              />
              <p class="text-lightSlate-700 max-w-100">
                <Trans key="content:_trn_no_addons_text" />
              </p>
            </div>
            <Button type="secondary" size="medium" onClick={props.onAddAddons}>
              <div class="i-hugeicons:add-01 h-4 w-4" />
              <Trans key="content:_trn_add_addons" />
            </Button>
          </>
        }
      >
        <div class="flex flex-col items-center gap-3">
          <p class="text-lightSlate-700 m-0 max-w-100">
            <Trans key="content:_trn_no_addons_match" />
          </p>
          <Show when={props.onClearSearch}>
            <TextLink tone="muted" onClick={props.onClearSearch}>
              <Trans key="content:_trn_clear_search" />
            </TextLink>
          </Show>
        </div>
      </Show>
    </div>
  )
}
