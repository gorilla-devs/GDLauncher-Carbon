/**
 * A `throw` in `finally` replaces whatever the body was throwing, so a
 * cleanup failure is rethrown only when the body passed. Otherwise it is
 * logged with `message` and the body's error stays the one reported.
 */
export function reportCleanupFailure(
  cleanupError: unknown,
  alreadyFailed: boolean,
  message: string
): void {
  if (!alreadyFailed) {
    // The body passed, so there is no body error for this throw to replace.
    // eslint-disable-next-line no-unsafe-finally
    throw cleanupError
  }
  console.error(message, cleanupError)
}

/**
 * Runs `body`, then always `cleanup`. With `cleanupErrorMessage`, a cleanup
 * failure goes through `reportCleanupFailure`; without it, `cleanup` gets
 * whether the body failed and reports its own steps.
 */
export async function withCleanup<T>(
  body: () => Promise<T>,
  cleanup: () => Promise<void>,
  cleanupErrorMessage: string
): Promise<T>
export async function withCleanup<T>(
  body: () => Promise<T>,
  cleanup: (alreadyFailed: boolean) => Promise<void>
): Promise<T>
export async function withCleanup<T>(
  body: () => Promise<T>,
  cleanup: (() => Promise<void>) | ((alreadyFailed: boolean) => Promise<void>),
  cleanupErrorMessage?: string
): Promise<T> {
  let alreadyFailed = false
  try {
    return await body()
  } catch (error) {
    alreadyFailed = true
    throw error
  } finally {
    if (cleanupErrorMessage === undefined) {
      await (cleanup as (alreadyFailed: boolean) => Promise<void>)(
        alreadyFailed
      )
    } else {
      try {
        await (cleanup as () => Promise<void>)()
      } catch (cleanupError) {
        reportCleanupFailure(cleanupError, alreadyFailed, cleanupErrorMessage)
      }
    }
  }
}

/** Awaits every step, then applies the body-failure policy once. Presence is
 * tracked so `throw undefined` stays the first thrown value. */
export async function runCleanupSteps(
  steps: (() => Promise<void>)[],
  alreadyFailed: boolean,
  message: string
): Promise<void> {
  let hasError = false
  let firstError: unknown
  for (const step of steps) {
    try {
      await step()
    } catch (error) {
      if (!hasError) {
        hasError = true
        firstError = error
      } else {
        console.error(message, error)
      }
    }
  }
  if (hasError) reportCleanupFailure(firstError, alreadyFailed, message)
}
