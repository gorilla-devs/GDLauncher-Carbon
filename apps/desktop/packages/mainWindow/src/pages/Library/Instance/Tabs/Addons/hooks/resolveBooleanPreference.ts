/**
 * The settled value of a preference query, or `ensureResolved()` (e.g.
 * `queryClient.ensureQueryData`) while it loads, so "loading" never reads as
 * false. Free of app imports for unit tests.
 */
export async function resolveBooleanPreference(
  query: { isLoading: boolean; data: boolean | undefined },
  ensureResolved: () => Promise<boolean>
): Promise<boolean> {
  if (!query.isLoading) {
    return query.data === true
  }
  return (await ensureResolved()) === true
}
