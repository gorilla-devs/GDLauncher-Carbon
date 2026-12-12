import type {
  BeforeSendResponse,
  HeadersReceivedResponse,
  OnBeforeSendHeadersListenerDetails,
  OnHeadersReceivedListenerDetails
} from "electron"

/** Case-insensitive insert-only header write: existing values always win. */
export function upsertKeyValue(
  obj: Record<string, unknown>,
  keyToChange: string,
  value: unknown
) {
  const keyToChangeLower = keyToChange.toLowerCase()
  for (const key of Object.keys(obj)) {
    if (key.toLowerCase() === keyToChangeLower) {
      return
    }
  }
  obj[keyToChange] = value
}

/**
 * The session's only `onBeforeSendHeaders` listener (Electron allows one per
 * webRequest event per session). YouTube's embedded player needs a Referer
 * naming the embedding site, and file:// pages send none (error 153), so one is
 * added when missing. `callback` runs once; on an error the headers pass as they are.
 */
export function handleBeforeSendHeaders(
  details: OnBeforeSendHeadersListenerDetails,
  callback: (response: BeforeSendResponse) => void
): void {
  try {
    const requestHeaders = details.requestHeaders ?? {}

    let hostname = ""
    try {
      hostname = new URL(details.url).hostname
    } catch {
      // ignore unparseable URLs
    }
    if (
      hostname === "youtube.com" ||
      hostname.endsWith(".youtube.com") ||
      hostname === "youtube-nocookie.com" ||
      hostname.endsWith(".youtube-nocookie.com")
    ) {
      upsertKeyValue(requestHeaders, "Referer", "https://app.gdlauncher.com/")
    }

    callback({ requestHeaders })
  } catch (err) {
    console.error("[headers] onBeforeSendHeaders failed:", err)
    callback({})
  }
}

/**
 * The session's only `onHeadersReceived` listener (Electron allows one per
 * webRequest event per session). The renderer runs from file://, so
 * cross-origin responses get permissive CORS headers unless the server set its
 * own. `callback` runs once; on an error the headers pass as they are.
 */
export function handleHeadersReceived(
  details: OnHeadersReceivedListenerDetails,
  callback: (response: HeadersReceivedResponse) => void
): void {
  try {
    const responseHeaders = details.responseHeaders ?? {}
    upsertKeyValue(responseHeaders, "Access-Control-Allow-Origin", ["*"])
    upsertKeyValue(responseHeaders, "Access-Control-Allow-Headers", ["*"])
    callback({ responseHeaders })
  } catch (err) {
    console.error("[headers] onHeadersReceived failed:", err)
    callback({})
  }
}
