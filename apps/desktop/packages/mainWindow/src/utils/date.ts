import {
  format as formatDateFns,
  formatDistanceToNowStrict as formatDistanceToNowStrictDateFns
} from "date-fns"

/**
 * date-fns v4 throws a RangeError on an invalid Date, and platform dates
 * (CurseForge, Modrinth) may not parse, so the app formats dates through these
 * wrappers, which fall back to a placeholder.
 */
function toDate(value: Date | number | string): Date {
  return value instanceof Date ? value : new Date(value)
}

function isValidDate(value: Date): boolean {
  return !Number.isNaN(value.getTime())
}

/**
 * Like date-fns `format`, but returns `fallback` instead of throwing when
 * `value` doesn't parse into a valid Date.
 */
export function safeFormat(
  value: Date | number | string,
  formatStr: string,
  fallback = "—"
): string {
  const date = toDate(value)
  return isValidDate(date) ? formatDateFns(date, formatStr) : fallback
}

/**
 * Like date-fns `formatDistanceToNowStrict`, but returns `fallback` instead
 * of throwing when `value` doesn't parse into a valid Date.
 */
export function safeFormatDistanceToNowStrict(
  value: Date | number | string,
  options?: Parameters<typeof formatDistanceToNowStrictDateFns>[1],
  fallback = "—"
): string {
  const date = toDate(value)
  return isValidDate(date)
    ? formatDistanceToNowStrictDateFns(date, options)
    : fallback
}
