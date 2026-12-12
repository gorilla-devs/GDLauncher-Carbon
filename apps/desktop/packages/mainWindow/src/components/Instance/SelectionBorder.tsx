import { Show, createSignal, createEffect, onCleanup } from "solid-js"
import { TILE_SIZES } from "@/pages/Library/constants"

interface SelectionBorderProps {
  isSelected: boolean
  /** Use this tile size's fixed box instead of filling the parent (for folders). */
  size?: 1 | 2 | 3 | 4 | 5
}

/** The rect's `pathLength`, so the dash animation works for any size. */
const PATH_LENGTH = 1000

/**
 * The selected tile's outline (`library.tile.outline`). Fills the frame on
 * instance and server tiles; on folders it uses the fixed `size`. Corners
 * follow `--gdl-tile-radius`, and the stroke is inherited so themes can style
 * it. Drawn whole at once with reduced motion (index.html).
 */
const SelectionBorder = (props: SelectionBorderProps) => {
  // Track visibility and animation state
  const [isVisible, setIsVisible] = createSignal(props.isSelected)
  const [isExiting, setIsExiting] = createSignal(false)

  // Handle selection changes with exit animation
  createEffect(() => {
    const selected = props.isSelected
    if (selected) {
      setIsExiting(false)
      setIsVisible(true)
    } else if (isVisible()) {
      // Start exit animation
      setIsExiting(true)
      const timer = setTimeout(() => {
        setIsVisible(false)
        setIsExiting(false)
      }, 100) // Match undraw animation duration
      onCleanup(() => clearTimeout(timer))
    }
  })

  const outer = () =>
    props.size ? `${TILE_SIZES[props.size].widthPx + 4}px` : "100%"
  const inner = () =>
    props.size ? `${TILE_SIZES[props.size].widthPx}px` : "calc(100% - 4px)"

  return (
    <Show when={isVisible()}>
      {/* 2px inside the frame, so the 2px stroke straddles the picture's edge. */}
      <svg
        data-gdl="library.tile.outline"
        class="absolute pointer-events-none z-10"
        fill="none"
        stroke="rgb(var(--primary-500))"
        stroke-width="2"
        style={{
          top: "0px",
          left: "0px",
          width: outer(),
          height: outer()
        }}
      >
        <rect
          pathLength={PATH_LENGTH}
          class={
            isExiting() ? "selection-border-undraw" : "selection-border-draw"
          }
          // SVG geometry as CSS (missing from Solid's typings), so the rect
          // follows the frame's size and radius.
          style={[
            "x: 2px",
            "y: 2px",
            `width: ${inner()}`,
            `height: ${inner()}`,
            "rx: var(--gdl-tile-radius, calc(1rem * var(--radius-scale, 1)))",
            `--border-perimeter: ${PATH_LENGTH}`
          ].join("; ")}
        />
      </svg>
    </Show>
  )
}

export default SelectionBorder
