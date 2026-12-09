/**
 * Finds the notice at one of the updater's places ("updater-checking",
 * "updater-downloading", "updater-manual-update") among the shown ones. A
 * place's id gets a number once a notice there was closed.
 */
export const noticeAt = (place: string) => (shown: { id: string | number }) =>
  shown.id === place || String(shown.id).startsWith(`${place}-`)
