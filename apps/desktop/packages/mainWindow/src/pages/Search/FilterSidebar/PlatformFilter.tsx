import { Collapsable, Radio } from "@gd/ui"
import { Trans } from "@gd/i18n"
import useSearchContext from "@/components/SearchInputContext"
import { capitalize } from "@/utils/helpers"
import { createUniqueId } from "solid-js"
import ModrinthLogo from "/assets/images/icons/modrinth_logo.svg"
import { PlatformLogo } from "@/components/PlatformLogo"

interface PlatformFilterProps {
  /** Set only on the docked panel. `ExpandedPanel` is mounted twice (docked
   *  and flyout), so only one copy carries the test ids. */
  testAnchors?: boolean
}

export function PlatformFilter(props: PlatformFilterProps) {
  const searchResults = useSearchContext()
  // The platforms are one radio group for the keyboard.
  const platformGroup = createUniqueId()

  const handleSelect = (value: string | number | string[] | undefined) => {
    const platform = value as "curseforge" | "modrinth"
    if (platform === searchResults?.searchQuery().searchApi) {
      searchResults?.setSearchQuery((prev) => ({
        ...prev,
        searchApi: null,
        platformFilters: null
      }))
    } else {
      searchResults?.setSearchQuery((prev) => ({
        ...prev,
        searchApi: platform,
        // Reset categories and sort when switching platforms since they're platform-specific
        categories: null,
        platformFilters: null
      }))
    }
  }

  return (
    <Collapsable
      title={
        <div class="flex items-center gap-2">
          <div class="i-hugeicons:globe-02 h-4 w-4" />
          <Trans key="search:_trn_platform" />
        </div>
      }
      defaultOpened
      noPadding
      count={searchResults?.searchQuery().searchApi ? 1 : 0}
      onClear={() => {
        searchResults?.setSearchQuery((prev) => ({
          ...prev,
          searchApi: null,
          platformFilters: null
        }))
      }}
    >
      <div class="flex flex-col px-2">
        {/* The test id sits on a wrapper: Radio takes no extra props, and its
            native input passes clicks on to its label. */}
        <div
          data-testid={
            props.testAnchors ? "search-platform-curseforge" : undefined
          }
        >
          <Radio
            name={platformGroup}
            value="curseforge"
            checked={searchResults?.searchQuery().searchApi === "curseforge"}
            onChange={handleSelect}
            allowDeselect
          >
            <div class="flex items-center gap-2">
              <PlatformLogo platform="curseforge" class="h-4 w-4" />
              {capitalize("curseforge")}
            </div>
          </Radio>
        </div>
        <div
          data-testid={
            props.testAnchors ? "search-platform-modrinth" : undefined
          }
        >
          <Radio
            name={platformGroup}
            value="modrinth"
            checked={searchResults?.searchQuery().searchApi === "modrinth"}
            onChange={handleSelect}
            allowDeselect
          >
            <div class="flex items-center gap-2">
              <img src={ModrinthLogo} class="h-4 w-4" />
              {capitalize("modrinth")}
            </div>
          </Radio>
        </div>
      </div>
    </Collapsable>
  )
}
