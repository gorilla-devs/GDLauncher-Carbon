// rspc wraps errors as {code, message}, where message is a JSON string with
// {cause, backtrace}. `parseRspcErrorPayload` is the one place that parses it,
// for the global toast and any UI that shows the same text. This module only
// imports the table of worded refusals, so plain helpers can use it.

import { isRefusal } from "./refusalText"

export interface RspcErrorCause {
  display: string
  code?: string
  data?: unknown
}

export interface ParsedRspcError {
  code?: number
  message?: string
  cause?: RspcErrorCause[]
  /** Set only when the payload parsed to valid JSON that isn't the expected
   *  `{cause}`/`{message}` shape (e.g. the bare literal `"null"`, a number,
   *  a string). Carries the untouched raw text so callers still have
   *  something to show instead of crashing on the missing fields. */
  display?: string
}

export function parseRspcErrorPayload(
  raw: string
): ParsedRspcError | undefined {
  let parsed: ParsedRspcError
  try {
    parsed = JSON.parse(raw) as ParsedRspcError
  } catch {
    return undefined
  }

  if (parsed == null || typeof parsed !== "object") {
    return { display: raw }
  }

  // rspc wraps errors as {code, message} where message is a JSON string containing {cause, backtrace}
  if (parsed.message && !parsed.cause) {
    try {
      const inner = JSON.parse(parsed.message) as { cause?: RspcErrorCause[] }
      if (inner.cause) {
        parsed = inner
      }
    } catch {
      // message wasn't JSON, keep parsed as-is
    }
  }

  return parsed
}

/** A short message for an rspc error or any thrown value: the first cause's
 *  `display`, else the payload's `message` or raw `display`, else the
 *  error's `message` or its string form. Use it to show an error inline:
 *  `error.message` can carry a full backend backtrace. */
export function extractErrorDisplay(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  const parsed = parseRspcErrorPayload(message)
  return (
    parsed?.cause?.[0]?.display ?? parsed?.message ?? parsed?.display ?? message
  )
}

/** The first cause of an rspc error that carries a machine-readable `code`
 *  (for example SERVER_RECOVERED_PROCESS), or undefined. */
export function extractErrorCodeCause(
  error: unknown
): RspcErrorCause | undefined {
  const message = error instanceof Error ? error.message : String(error)
  return parseRspcErrorPayload(message)?.cause?.find((c) => c.code)
}

/** The coded causes the global handler in rspcClient.ts has a presenter of
 *  its own for, a dialog or a toast that needs more than a sentence, each
 *  with what it needs to do so (its presenters are typed by these keys). */
export const GLOBALLY_PRESENTED = {
  ACCOUNT_BANNED: () => true,
  SERVER_RECOVERED_PROCESS: () => true,
  INSUFFICIENT_MEMORY: (cause: RspcErrorCause) => !!cause.data,
  JAVA_MISMATCH: (cause: RspcErrorCause) => !!cause.data,
  ACCOUNT_SIGN_IN_EXPIRED: (cause: RspcErrorCause) => !!cause.data,
  EULA_NOT_ACCEPTED: (cause: RspcErrorCause) => !!cause.data,
  RECYCLE_BIN_FULL: (cause: RspcErrorCause) => !!cause.data
}

export type GloballyPresentedCode = keyof typeof GLOBALLY_PRESENTED

/** Whether the global handler has a presenter of its own for this cause. */
export function hasOwnPresenter(
  cause: RspcErrorCause | undefined
): cause is RspcErrorCause & { code: GloballyPresentedCode } {
  if (
    !cause?.code ||
    !Object.prototype.hasOwnProperty.call(GLOBALLY_PRESENTED, cause.code)
  ) {
    return false
  }
  return GLOBALLY_PRESENTED[cause.code as GloballyPresentedCode](cause)
}

/** Whether the global handler in rspcClient.ts presents this coded cause
 *  itself: through its own presenter, or as a refusal it words from the
 *  table in refusalText.ts. A mutation's own failure toast stays quiet for
 *  these and only these. */
export function presentedGlobally(
  cause: RspcErrorCause | undefined
): cause is RspcErrorCause & { code: string } {
  return hasOwnPresenter(cause) || isRefusal(cause?.code)
}
