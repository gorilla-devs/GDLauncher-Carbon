import { followRecoveryUpdate, updateButtonView } from "./recoveryUpdate"

/**
 * The recovery screen's real update check, drawn as its main button on
 * stand-in elements, for tests that drive it from main's side without a DOM.
 */
export function recoveryUpdateScreen(
  invoke: (name: string, ...args: any[]) => Promise<any>
) {
  let pushed: (event: unknown, state: any) => void = () => {}
  const button = {
    textContent: "",
    disabled: false,
    style: {} as Record<string, string>
  }
  const status = {
    textContent: "",
    innerHTML: "",
    style: {} as Record<string, string>
  }
  const { click, ready } = followRecoveryUpdate({
    ipc: {
      invoke,
      on: (_: string, listener: (event: unknown, state: any) => void) => {
        pushed = listener
      }
    } as any,
    show: updateButtonView({
      button: button as any,
      status: status as any,
      progress: { style: {} } as any,
      bar: { style: {} } as any
    })
  })
  return {
    button,
    status,
    /** Settles once the screen has read main's state, and checked if idle. */
    ready,
    click,
    receive: (state: any) => pushed({}, state)
  }
}
