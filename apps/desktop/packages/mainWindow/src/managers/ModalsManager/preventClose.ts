// Free of app imports so it can be unit tested alone.

/**
 * True if either the registry's `preventClose` (passed in by the caller) or
 * the entry's live ModalLayout accessor blocks the close.
 */
export function resolvePreventClose(
  registryPreventClose: boolean | (() => boolean) | undefined,
  entry: { preventCloseAccessor?: () => boolean }
): boolean {
  const registryPrevents =
    typeof registryPreventClose === "function"
      ? registryPreventClose()
      : registryPreventClose === true
  return registryPrevents || entry.preventCloseAccessor?.() === true
}

/** False when no modal is open. */
export function topModalBlocksClose(
  stack: readonly { name: string; preventCloseAccessor?: () => boolean }[],
  registryFor: (name: string) => boolean | (() => boolean) | undefined
): boolean {
  const top = stack[stack.length - 1]
  return top !== undefined && resolvePreventClose(registryFor(top.name), top)
}
