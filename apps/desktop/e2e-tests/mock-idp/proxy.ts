import type { IncomingMessage, ServerResponse } from "node:http"

export interface StubResponse {
  status: number
  contentType: string
  body: string
}

/**
 * The GDL routes the launcher calls between startup and the library
 * rendering, answered locally when there is no api-test to proxy to.
 * `/v1/auth/token` is answered by the server, since it returns the run's token.
 */
export const STANDALONE_STUBS: Record<string, StubResponse> = {
  // Matches `GDLUser` field for field, with the `Option` fields as `null` as
  // a real response sends them.
  "/v1/users/user": {
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({
      email: "e2e@e2e.invalid",
      microsoft_oid: "e2e2e2e2-e2e2-0e2e-8e2e-000000000000",
      display_name: "e2e_standalone",
      friend_code: "E2E-STANDALONE",
      profile_icon_url: "https://example.invalid/e2e-standalone-icon.png",
      has_custom_avatar: false,
      microsoft_email: "e2e@e2e.invalid",
      is_verified: true,
      has_pending_verification: false,
      has_pending_deletion_request: false,
      verification_timeout: null,
      deletion_timeout: null,
      email_change_timeout: null,
      display_name_change_timeout: null,
      verification_timeout_at: null,
      deletion_timeout_at: null,
      email_change_timeout_at: null,
      display_name_change_timeout_at: null,
      scheduled_deletion_effective_at: null
    })
  },
  // `TermsAndPrivacy::get_latest_consent_sha` reads the body as text: the
  // checksum itself, not JSON.
  "/v1/latest_consent_checksum": {
    status: 200,
    contentType: "text/plain",
    body: "e2e-standalone-consent"
  },
  // `fetch_terms_of_service_body` reads this with `.text()` and feeds it
  // straight to the markdown renderer, so the body is raw markdown.
  "/v1/terms_of_service_md": {
    status: 200,
    contentType: "text/markdown",
    body: "# Terms of Service\n\nStandalone e2e stub.\n"
  },
  // `fetch_privacy_statement_body` reads this with `.text()` too.
  "/v1/privacy_statement_md": {
    status: 200,
    contentType: "text/markdown",
    body: "# Privacy Statement\n\nStandalone e2e stub.\n"
  },
  // `TermsAndPrivacy::record_consent` reads the body as text: the accepted
  // checksum as a bare string.
  "/v1/record_consent": {
    status: 200,
    contentType: "text/plain",
    body: "e2e-standalone-consent"
  },
  // Decoded as `Vec<Announcement>`, so an empty array is enough.
  "/v1/announcements": {
    status: 200,
    contentType: "application/json",
    body: JSON.stringify([])
  },
  // Singular, a separate call at app init whose result is ignored. Stubbed so
  // a standalone run doesn't log a 501 for it.
  "/v1/announcement": {
    status: 200,
    contentType: "application/json",
    body: JSON.stringify([])
  }
}

export function standaloneStub(route: string): StubResponse | undefined {
  return STANDALONE_STUBS[route]
}

/**
 * Headers stripped from a forwarded request: `host` must name the upstream,
 * the rest are hop-by-hop (RFC 7230 §6.1) or recomputed, and some make
 * `fetch` throw.
 */
const STRIPPED_HEADERS = new Set([
  "host",
  "connection",
  "keep-alive",
  "transfer-encoding",
  "upgrade",
  "te",
  "trailer",
  "proxy-authorization",
  "proxy-authenticate",
  "content-length"
])

/**
 * Replays a request against the real api-test host and streams the answer back
 * unchanged, so every GDL call except the token exchange exercises the real
 * backend with a real token.
 *
 * `route` must already carry the query string (e.g. `/v1/x?limit=10`).
 */
export async function forwardToApiTest(
  req: IncomingMessage,
  res: ServerResponse,
  body: Buffer,
  apiTestBase: string,
  route: string
): Promise<void> {
  // Concatenated, not resolved: `new URL("/v1/x", "https://host/api")` drops
  // the `/api` path. The trailing slash is trimmed to avoid a doubled slash.
  const target = `${apiTestBase.replace(/\/+$/, "")}${route}`
  const headers = new Headers()

  for (const [key, value] of Object.entries(req.headers)) {
    if (STRIPPED_HEADERS.has(key)) {
      continue
    }
    if (typeof value === "string") {
      headers.set(key, value)
    }
  }

  const upstream = await fetch(target, {
    method: req.method,
    headers,
    // fetch's BodyInit doesn't structurally accept a Buffer; wrapping it in
    // a Uint8Array carries the same bytes in a type fetch will accept.
    body:
      req.method === "GET" || req.method === "HEAD"
        ? undefined
        : new Uint8Array(body)
  })

  const payload = Buffer.from(await upstream.arrayBuffer())

  res.writeHead(upstream.status, {
    "content-type": upstream.headers.get("content-type") ?? "application/json",
    "content-length": payload.byteLength
  })
  res.end(payload)
}
