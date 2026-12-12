import { JSX, createSignal } from "solid-js"

/** The map fills the tab and the instance header folds away, like the Logs full screen. */
export const [isMapFilled, setMapFilled] = createSignal(false)

// The list and pane scroll themselves, so the tab takes the remaining height.
const WorldsRouteWrapper = (props: { children?: JSX.Element }) => {
  return (
    <div
      style={{
        height: isMapFilled() ? "calc(100vh - 155px)" : "calc(100vh - 396px)"
      }}
    >
      {props.children}
    </div>
  )
}

export default WorldsRouteWrapper
