import { parseInvalidateFrame, invalidationKey } from "./queryInvalidation"
import {
  QueryClient,
  QueryCache,
  MutationCache,
  createQuery as solidCreateQuery,
  createMutation as solidCreateMutation,
  type UseQueryResult,
  type UseMutationResult,
  type SolidQueryOptions,
  type SolidMutationOptions
} from "@tanstack/solid-query"
import type { Procedures } from "@gd/core_module"
import { toast } from "@gd/ui"
import { coreStopped } from "./coreStopped"
import { i18n } from "@gd/i18n"
import { dispatchBannedEvent } from "./bannedEventBridge"
import { errorToastCopyAction } from "./errorToastCopyAction"
import { NETWORK_ERROR_RE, THROTTLE_ERROR_RE } from "./errorClassification"
import {
  dispatchMemoryWarningEvent,
  type InsufficientMemoryData
} from "./memoryWarningBridge"
import {
  dispatchServerEulaEvent,
  type ServerEulaData
} from "./serverEulaBridge"
import {
  dispatchSignInExpiredEvent,
  type SignInExpiredData
} from "./signInExpiredBridge"
import {
  dispatchJavaMismatchEvent,
  type JavaMismatchData
} from "./javaMismatchBridge"
import {
  recoveredServerRefusalKey,
  type RecoveredServerRefusal
} from "./recoveredServer"
import {
  hasOwnPresenter,
  parseRspcErrorPayload,
  presentedGlobally,
  type GloballyPresentedCode,
  type ParsedRspcError,
  type RspcErrorCause
} from "./rspcErrorText"
import { refreshWorldsAfter, refusalText } from "./refusalText"
import { fullBinRefusals, offerDeleteForGood } from "./deleteForGood"

export { extractErrorDisplay } from "./rspcErrorText"

// ---------------------------------------------------------------------------
// Procedure type utilities
// ---------------------------------------------------------------------------

type QProcs = Procedures["queries"]
type MProcs = Procedures["mutations"]

type QKey = QProcs["key"]
type MKey = MProcs["key"]

type QInput<K extends QKey> = Extract<QProcs, { key: K }>["input"]
type QResult<K extends QKey> = Extract<QProcs, { key: K }>["result"]

type MInput<K extends MKey> = Extract<MProcs, { key: K }>["input"]
type MResult<K extends MKey> = Extract<MProcs, { key: K }>["result"]

// Map `never` input to `undefined` so callers can do .mutate(undefined)
type MInputVar<K extends MKey> = MInput<K> extends never ? undefined : MInput<K>

type QKeyArr<K extends QKey> = QInput<K> extends never ? [K] : [K, QInput<K>]

// Options types for the public API
type RspcQueryOpts<K extends QKey> = Omit<
  SolidQueryOptions<QResult<K>, RSPCError, QResult<K>, QKeyArr<K>>,
  "queryKey"
> & {
  queryKey: QKeyArr<K>
}

type RspcMutationOpts<K extends MKey, TContext = unknown> = Omit<
  SolidMutationOptions<MResult<K>, RSPCError, MInputVar<K>, TContext>,
  "mutationKey" | "mutationFn"
> & {
  mutationKey: [K] | K
  mutationFn?: (input: MInputVar<K>) => Promise<MResult<K>>
}

// ---------------------------------------------------------------------------
// RSPCError — drop-in replacement for @rspc/client's RSPCError
// ---------------------------------------------------------------------------

export class RSPCError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "RSPCError"
  }
}

// ---------------------------------------------------------------------------
// Error toast deduplication
//
// Failing background queries used to spawn one toast per request, which flooded
// the UI when offline or when a platform API rate-limited us. Connection-level
// and rate-limit errors each collapse into one shared toast regardless of the
// exact URL/endpoint in the message; everything else dedups on its exact text.
// ---------------------------------------------------------------------------

// Mutations get a short cooldown so a deliberate user retry still gives
// feedback, while a bulk operation ("Update All") can't burst dozens of
// identical toasts.
const ERROR_TOAST_COOLDOWN_MS = { query: 60_000, mutation: 5_000 }

const errorToastLastShown = new Map<string, number>()

function showDedupedErrorToast(display: string, source: "query" | "mutation") {
  // The background service stopped: every request fails, which reads as a
  // network problem. The notice over the launcher says what happened.
  if (coreStopped()) return
  let key = `message:${display}`
  let message = display
  let description: string | undefined

  // `|| display` covers errors fired before i18n has initialized, where t()
  // returns undefined
  if (NETWORK_ERROR_RE.test(display)) {
    key = "network"
    message = i18n.t("errors:_trn_network_error_toast") || display
    description = display
  } else if (THROTTLE_ERROR_RE.test(display)) {
    key = "throttle"
    message = i18n.t("errors:_trn_rate_limited_toast") || display
    description = display
  }

  const now = Date.now()

  const lastShown = errorToastLastShown.get(key)
  if (
    lastShown !== undefined &&
    now - lastShown < ERROR_TOAST_COOLDOWN_MS[source]
  ) {
    return
  }

  if (errorToastLastShown.size > 200) {
    for (const [seenKey, shownAt] of errorToastLastShown) {
      if (now - shownAt > 300_000) {
        errorToastLastShown.delete(seenKey)
      }
    }
  }

  errorToastLastShown.set(key, now)

  // The full technical error is what users need when reporting a bug, but a
  // friendly network/throttle toast hides it behind a generic message. Offer a
  // one-click copy of the raw `display` regardless of how the toast is worded.
  toast.error(message, {
    action: errorToastCopyAction(display),
    ...(description && { description })
  })
}

// ---------------------------------------------------------------------------
// Global error handler shared by every query and mutation cache entry
// ---------------------------------------------------------------------------

// How this handler presents each coded cause in GLOBALLY_PRESENTED. Keyed by
// that table; with the refusals worded below, a code is presented here
// exactly when a mutation's own failure toast (mutationErrorToast.ts) stays
// quiet for it.
const globalPresenters: Record<
  GloballyPresentedCode,
  (
    cause: RspcErrorCause,
    parsed: ParsedRspcError,
    source: "query" | "mutation",
    sendAgain?: () => Promise<unknown>
  ) => void
> = {
  ACCOUNT_BANNED: () => dispatchBannedEvent(),
  INSUFFICIENT_MEMORY: (cause) =>
    dispatchMemoryWarningEvent(cause.data as InsufficientMemoryData),
  // A launch held back on a Java that doesn't fit: the crash help dialog
  // asks first.
  JAVA_MISMATCH: (cause) =>
    dispatchJavaMismatchEvent(cause.data as JavaMismatchData),
  ACCOUNT_SIGN_IN_EXPIRED: (cause) =>
    dispatchSignInExpiredEvent(cause.data as SignInExpiredData),
  EULA_NOT_ACCEPTED: (cause) =>
    dispatchServerEulaEvent(cause.data as ServerEulaData),
  // A server's record from an earlier session refused the action: say so in
  // the user's language and send them to the server page, which has the way
  // out. `|| display` covers a kind this build does not know, and i18n not
  // being ready yet.
  SERVER_RECOVERED_PROCESS: (cause, parsed, source) => {
    const key = recoveredServerRefusalKey(cause.data)
    const pid = (cause.data as RecoveredServerRefusal | undefined)?.pid
    const display =
      (key && i18n.t(key, { pid })) ||
      cause.display ||
      parsed.cause?.[0]?.display
    if (display) showDedupedErrorToast(display, source)
  },
  // A delete the Recycle Bin refused for lack of room: "Delete for good"
  // sends the same request again once its token is allowed.
  RECYCLE_BIN_FULL: (cause, _parsed, _source, sendAgain) => {
    const refusals = fullBinRefusals([cause])
    if (sendAgain) offerDeleteForGood(refusals, allowDeleteForGood, sendAgain)
    else showDedupedErrorToast(cause.display, "mutation")
  }
}

/** Lets the deletes the Recycle Bin refused with `tokens` erase what they
 *  name, when they are sent again. */
export function allowDeleteForGood(tokens: string[]): Promise<null> {
  return rspcFetch<null>("mutation", "settings.allowDeleteForGood", tokens)
}

// A refusal with a sentence in refusalText.ts needs no presenter of its own:
// one toast in the player's language, whichever request was refused. Where
// the refusal says the world list is out of date, the worlds of the
// request's instance are read again.
function presentRefusal(
  cause: RspcErrorCause,
  parsed: ParsedRspcError,
  source: "query" | "mutation",
  input: unknown
) {
  const display = refusalText(
    cause.code,
    cause.data,
    cause.display || parsed.cause?.[0]?.display
  )
  if (display) showDedupedErrorToast(display, source)
  const instanceId = (input as { instance_id?: unknown } | null | undefined)
    ?.instance_id
  refreshWorldsAfter(
    cause.code,
    queryClient,
    typeof instanceId === "number" ? instanceId : undefined
  )
}

function firstCodedCause(
  parsed: ParsedRspcError | undefined
): RspcErrorCause | undefined {
  return parsed?.cause?.find((c) => c.code)
}

/** The code of an rspc error's first cause that has one, such as
 *  `INSUFFICIENT_MEMORY`, for UI that reacts to a specific failure. */
export function rspcErrorCode(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined
  return firstCodedCause(parseRspcErrorPayload(error.message))?.code
}

/** The code of the first cause that carries one (for example `THEME_INVALID`),
 *  or undefined when the error has no code or doesn't parse. */
export function extractErrorCode(error: unknown): string | undefined {
  const message = error instanceof Error ? error.message : String(error)
  return firstCodedCause(parseRspcErrorPayload(message))?.code
}

/** Errors the core raises on purpose so the UI can ask the user something
 *  (a dialog), not failures: they are logged at debug level only. */
const EXPECTED_ERROR_CODES = new Set(["INSUFFICIENT_MEMORY", "JAVA_MISMATCH"])

function logRspcError(error: Error, parsed: ParsedRspcError | undefined) {
  const code = firstCodedCause(parsed)?.code
  if (code && EXPECTED_ERROR_CODES.has(code)) {
    console.debug("RSPC flow-control error:", code)
    return
  }
  console.error("RSPC error:", error)
}

// Exported for unit testing (see rspcClient.test.ts) — not meant to be
// called from application code, which reaches this only through the
// QueryCache/MutationCache `onError` wiring below. `localToast` is set for a
// mutation that shows its own failure toast (see mutationErrorToast.ts): the
// plain cause is then left to that toast, and only the codes this handler
// presents itself are handled here. `input` is what a refused mutation was
// sent with, and `sendAgain` sends it once more as it was.
export function handleGlobalError(
  error: Error,
  source: "query" | "mutation",
  localToast = false,
  input?: unknown,
  sendAgain?: () => Promise<unknown>
) {
  const parsed = parseRspcErrorPayload(error.message)
  const errorCause = firstCodedCause(parsed)
  const errorCode = errorCause?.code

  // A theme error is an author's typo, not a bug: one warning with the
  // detail, no backtrace, no toast (the theme code shows its own translated
  // one). Nothing picks up a renderer console.error today; theme errors stay
  // off it so a future renderer SDK or console capture won't count them.
  if (errorCode?.startsWith("THEME_")) {
    console.warn("Theme error:", errorCause?.display ?? error.message)
    return
  }

  logRspcError(error, parsed)
  if (!parsed) {
    if (!localToast) showDedupedErrorToast(error.message, source)
    return
  }

  // A coded cause is presented only through `globalPresenters` or as a
  // worded refusal; any other code is left to the caller.
  if (presentedGlobally(errorCause)) {
    if (hasOwnPresenter(errorCause))
      globalPresenters[errorCause.code](errorCause, parsed, source, sendAgain)
    else presentRefusal(errorCause, parsed, source, input)
    return
  }

  if (errorCause || localToast) {
    return
  }

  // Already confirmed by the checks below — read the value straight off
  // `parsed` instead of re-running `extractErrorDisplay` (which would just
  // re-parse `error.message` a second time for the same result).
  const display = parsed.cause?.[0]?.display ?? parsed.display
  if (display) {
    showDedupedErrorToast(display, source)
  }
}

// ---------------------------------------------------------------------------
// QueryClient (same defaults as before, now with global error caches)
// ---------------------------------------------------------------------------

export const queryClient: QueryClient = new QueryClient({
  // A query that shows its failure in place (an inline error with Retry)
  // sets the same `meta` as a mutation with its own toast, so the global
  // toast does not repeat it.
  queryCache: new QueryCache({
    onError: (error, query) => {
      // `meta: { silentError: true }` opts a query out altogether, for UI
      // that shows the error inline itself.
      if (query.meta?.silentError === true) return
      handleGlobalError(error, "query", query.meta?.localErrorToast === true)
    }
  }),
  mutationCache: new MutationCache({
    onError: (error, variables, _result, mutation) =>
      handleGlobalError(
        error,
        "mutation",
        mutation.meta?.localErrorToast === true,
        variables,
        // As a component's mutate does: its own callbacks run again.
        () =>
          queryClient
            .getMutationCache()
            .build(queryClient, mutation.options)
            .execute(variables)
      )
  }),
  defaultOptions: {
    queries: {
      refetchOnWindowFocus: false,
      networkMode: "always",
      retry: false
    },
    mutations: {
      networkMode: "always"
    }
  }
})

// ---------------------------------------------------------------------------
// HTTP transport
// ---------------------------------------------------------------------------

export let port: number | null = null
export let apiToken: string | null = null

const AUTH_HEADER = "x-api-token"
const AUTH_QUERY = "_token"

/** Returns `http://127.0.0.1:<port>` once initialised. */
export function apiBase(): string {
  if (port === null) {
    throw new Error("rspc client not initialised")
  }
  return `http://127.0.0.1:${port}`
}

/** Builds a URL with the auth token appended as a query param. Use for `<img src=...>`
 *  and any place where custom headers cannot be set. */
export function apiUrl(path: string): string {
  const base = `${apiBase()}${path.startsWith("/") ? path : `/${path}`}`
  if (!apiToken) return base
  const sep = base.includes("?") ? "&" : "?"
  return `${base}${sep}${AUTH_QUERY}=${apiToken}`
}

/** Builds a `ws://...` URL with the auth token appended. */
export function apiWsUrl(path: string): string {
  if (port === null) {
    throw new Error("rspc client not initialised")
  }
  const base = `ws://127.0.0.1:${port}${path.startsWith("/") ? path : `/${path}`}`
  if (!apiToken) return base
  const sep = base.includes("?") ? "&" : "?"
  return `${base}${sep}${AUTH_QUERY}=${apiToken}`
}

/** Wrapper for `fetch` against the local API that attaches the auth token header. */
export function apiFetch(path: string, init?: RequestInit): Promise<Response> {
  const url = path.startsWith("http")
    ? path
    : `${apiBase()}${path.startsWith("/") ? path : `/${path}`}`
  const headers = new Headers(init?.headers ?? {})
  if (apiToken && !headers.has(AUTH_HEADER)) {
    headers.set(AUTH_HEADER, apiToken)
  }
  return fetch(url, { ...init, headers })
}

async function rspcFetch<T>(
  method: "query" | "mutation",
  key: string,
  input?: unknown,
  opts?: { signal?: AbortSignal }
): Promise<T> {
  const base = `http://127.0.0.1:${port}/rspc/${key}`

  const headers: Record<string, string> = {}
  if (apiToken) headers[AUTH_HEADER] = apiToken

  let resp: Response
  if (method === "query") {
    const url =
      input !== undefined
        ? `${base}?input=${encodeURIComponent(JSON.stringify(input))}`
        : base
    resp = await fetch(url, { signal: opts?.signal, headers })
  } else {
    resp = await fetch(base, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: input !== undefined ? JSON.stringify(input) : null,
      signal: opts?.signal
    })
  }

  if (!resp.ok) {
    throw new RSPCError(
      `HTTP ${resp.status}: ${resp.statusText} for ${method} ${key}`
    )
  }

  const body = await resp.json()

  if (body.result?.type === "error") {
    throw new RSPCError(JSON.stringify(body.result.data))
  }

  return body.result.data as T
}

// ---------------------------------------------------------------------------
// rspc object — same API surface as createSolidQueryHooks<Procedures>()
// ---------------------------------------------------------------------------

export const rspc = {
  createQuery<K extends QKey>(
    optsFn: () => RspcQueryOpts<K>
  ): UseQueryResult<QResult<K>, RSPCError> {
    return solidCreateQuery((() => {
      const opts = optsFn()
      const key = opts.queryKey[0] as string
      const input: unknown =
        opts.queryKey.length > 1 ? opts.queryKey[1] : undefined

      return {
        ...opts,
        queryFn:
          opts.queryFn ??
          ((ctx: { signal: AbortSignal }) =>
            rspcFetch<QResult<K>>("query", key, input, {
              signal: ctx.signal
            }))
      }
    }) as () => SolidQueryOptions<
      QResult<K>,
      RSPCError,
      QResult<K>,
      QKeyArr<K>
    > & {
      initialData?: undefined
    })
  },

  createMutation<K extends MKey, TContext = unknown>(
    optsFn: () => RspcMutationOpts<K, TContext>
  ): UseMutationResult<MResult<K>, RSPCError, MInputVar<K>, TContext> {
    return solidCreateMutation((() => {
      const { mutationKey: rawKey, mutationFn: customFn, ...rest } = optsFn()
      const key: string = Array.isArray(rawKey) ? rawKey[0] : rawKey
      const normalizedKey: readonly unknown[] = Array.isArray(rawKey)
        ? rawKey
        : [rawKey]

      return {
        ...rest,
        mutationKey: normalizedKey,
        mutationFn:
          customFn ??
          ((input: MInputVar<K>) =>
            rspcFetch<MResult<K>>("mutation", key, input))
      } satisfies SolidMutationOptions<
        MResult<K>,
        RSPCError,
        MInputVar<K>,
        TContext
      >
    }) as () => SolidMutationOptions<
      MResult<K>,
      RSPCError,
      MInputVar<K>,
      TContext
    >)
  },

  useContext() {
    return {
      client: {
        query: <K extends QKey>(
          args: QInput<K> extends never ? [K] : [K, QInput<K>],
          opts?: { signal?: AbortSignal }
        ): Promise<QResult<K>> =>
          rspcFetch<QResult<K>>(
            "query",
            args[0] as string,
            args.length > 1 ? args[1] : undefined,
            opts
          ),
        mutation: <K extends MKey>(
          args: MInput<K> extends never ? [K] : [K, MInput<K>]
        ): Promise<MResult<K>> =>
          rspcFetch<MResult<K>>(
            "mutation",
            args[0] as string,
            args.length > 1 ? args[1] : undefined
          )
      },
      queryClient
    }
  }
}

// ---------------------------------------------------------------------------
// Initialisation (called once when the backend port is known)
// ---------------------------------------------------------------------------

export { parseInvalidateFrame } from "./queryInvalidation"

export default function initRspc(_port: number, _apiToken: string) {
  port = _port
  apiToken = _apiToken

  const createInvalidateQuery = () => {
    let socket: WebSocket | undefined
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined
    let disposed = false
    let connectedOnce = false
    let connected = false
    let refreshRunning = false
    let refreshPending = false

    const coreState = (query: { queryKey: readonly unknown[] }) =>
      typeof query.queryKey[0] === "string" &&
      !query.queryKey[0].startsWith("modplatforms.")

    const catchUp = async () => {
      if (refreshRunning || disposed || !connected) return
      refreshRunning = true
      try {
        // An open during a previous refresh queues one newest-gap follow-up.
        // A disconnected owner waits for the next successful open.
        while (refreshPending && connected && !disposed) {
          refreshPending = false
          try {
            await queryClient.invalidateQueries(
              { predicate: coreState, refetchType: "active" },
              { throwOnError: true }
            )
          } catch (error) {
            console.error("Invalidations channel refresh error:", error)
          }
        }
      } finally {
        refreshRunning = false
      }
    }

    function connect() {
      reconnectTimer = undefined
      if (disposed) return
      const base = `ws://127.0.0.1:${_port}/invalidations`
      const url = _apiToken ? `${base}?${AUTH_QUERY}=${_apiToken}` : base
      const current = new WebSocket(url)
      socket = current
      let opened = false
      const ownsSocket = () => !disposed && socket === current

      current.addEventListener("open", () => {
        if (!ownsSocket() || opened) return
        opened = true
        connected = true
        clearTimeout(reconnectTimer)
        reconnectTimer = undefined
        console.log("Invalidations channel connected")
        // First open uses normal initial query fetching; only reconnects catch up.
        if (connectedOnce) {
          refreshPending = true
          void catchUp()
        }
        connectedOnce = true
      })

      current.addEventListener("message", (event) => {
        if (!ownsSocket() || !connected) return
        const data = parseInvalidateFrame(event.data)
        if (!data) return
        if (data.key === "instance.deleteInstanceFailed") {
          const args = data.args as {
            instanceId?: number
            error?: string
            code?: string | null
            data?: unknown
          } | null
          const refusals = fullBinRefusals(args ? [args] : [])
          if (refusals.length > 0 && typeof args?.instanceId === "number") {
            const instanceId = args.instanceId
            offerDeleteForGood(refusals, allowDeleteForGood, () =>
              rspcFetch("mutation", "instance.deleteInstance", instanceId)
            )
            return
          }
          toast.error(i18n.t("notifications:_trn_cannot_delete_instance"), {
            description: args?.error
          })
          return
        }
        queryClient
          .invalidateQueries({ queryKey: invalidationKey(data) })
          .catch((error) => {
            console.error("Invalidations channel error:", error)
          })
      })

      current.addEventListener("close", () => {
        if (!ownsSocket()) return
        connected = false
        // Nothing to reconnect to once the background service stopped.
        if (reconnectTimer !== undefined || coreStopped()) return
        console.log(
          "Invalidations channel disconnected. Attempting to reconnect..."
        )
        reconnectTimer = setTimeout(connect, 1000)
      })
      current.addEventListener("error", (error) => {
        if (!ownsSocket()) return
        console.error("Invalidations channel error:", error)
        current.close()
      })
    }

    connect()
    return () => {
      if (disposed) return
      disposed = true
      connected = false
      refreshPending = false
      clearTimeout(reconnectTimer)
      reconnectTimer = undefined
      socket?.close()
      socket = undefined
    }
  }

  return {
    createInvalidateQuery
  }
}
