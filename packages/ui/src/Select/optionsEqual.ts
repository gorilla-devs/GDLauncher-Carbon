/** Compares two `Select` `options` arrays by content, not identity: Kobalte
 *  rebuilds the open dropdown whenever it gets a new array.
 *
 *  Options compare by `optionKey` when given; otherwise primitives compare by
 *  `===` and objects by their JSON. */
export function optionsEqual<T>(
  prev: readonly T[],
  next: readonly T[],
  optionKey?: (option: T) => string
): boolean {
  if (prev === next) return true
  if (prev.length !== next.length) return false

  for (let i = 0; i < prev.length; i++) {
    if (!sameOption(prev[i], next[i], optionKey)) return false
  }

  return true
}

function sameOption<T>(a: T, b: T, optionKey?: (option: T) => string): boolean {
  if (a === b) return true

  if (optionKey) return optionKey(a) === optionKey(b)

  if (
    typeof a !== "object" ||
    a === null ||
    typeof b !== "object" ||
    b === null
  ) {
    // Primitives already failed the `===` check above.
    return false
  }

  try {
    return JSON.stringify(a) === JSON.stringify(b)
  } catch {
    // Not serializable (a circular reference, say): treat as changed.
    return false
  }
}
