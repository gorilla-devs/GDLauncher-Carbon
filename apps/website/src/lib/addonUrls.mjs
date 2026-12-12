/** Recognizes external HTTP(S) links, bare host names included. Relative
 * site paths, credentials, other schemes and malformed input give null
 * instead of being resolved against the launcher site. */
export function normalizeExternalWikiUrl(value) {
  if (typeof value !== "string") return null
  const input = value.trim()
  if (!input || /[\s\\\u0000-\u001f\u007f]/.test(input)) return null
  const absolute = /^https?:\/\//i.test(input)
  const bareHost = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}(?::\d{1,5})?(?:[/?#].*)?$/i.test(input)
  if (!absolute && !bareHost) return null
  try {
    const url = new URL(absolute ? input : `https://${input}`)
    if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password) return null
    return url.href
  } catch { return null }
}
