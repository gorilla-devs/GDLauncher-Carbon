import { createEffect, Accessor } from "solid-js"
import { useGDNavigate } from "@/managers/NavigationManager"

interface UseEntityGoneGuardOptions<T> {
  id: Accessor<number>
  /** The list the entity should appear in. */
  list: Accessor<T[] | undefined>
  isFetching: Accessor<boolean>
  matches: (item: T, id: number) => boolean
  /** Where to go once `id` is confirmed absent. */
  redirectTo: string
}

/**
 * Leaves the page when its entity is gone (e.g. deleted elsewhere). Skips
 * route ids that do not parse, and waits while `list` refetches, since its
 * data may predate the entity being viewed.
 */
export const useEntityGoneGuard = <T>(
  options: UseEntityGoneGuardOptions<T>
) => {
  const navigator = useGDNavigate()

  createEffect(() => {
    const id = options.id()

    if (!Number.isInteger(id)) return

    const items = options.list()
    if (!items) return

    if (options.isFetching()) return

    if (!items.some((item) => options.matches(item, id))) {
      navigator.navigate(options.redirectTo)
    }
  })
}
