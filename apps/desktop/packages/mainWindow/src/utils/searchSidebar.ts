/**
 * Whether the filter sidebar has anything to act on: its controls act on
 * search results, which a share preview and a direct lookup (`#id`, a pasted
 * link) are not. It stays for a direct lookup made while adding to an
 * instance or server, as its header names that target and leads back to it.
 */
export function searchSidebarApplies(search: {
  share: boolean
  direct: boolean
  addingToInstanceOrServer: boolean
}): boolean {
  if (search.share) return false
  if (search.direct) return search.addingToInstanceOrServer
  return true
}
