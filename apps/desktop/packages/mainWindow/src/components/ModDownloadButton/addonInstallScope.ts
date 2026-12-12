import type { TypedTFunction } from "@gd/i18n"

/** Toasts render titles as text, so no HTML escaping ("Farmer&#39;s Delight"). */
const titleOptions = (title: string) => ({
  title,
  interpolation: { escapeValue: false }
})

/**
 * A data pack placed in the instance (`staged`) says where to add it next,
 * unless it went into `world` directly.
 */
export function addonInstallCompletion(
  t: TypedTFunction,
  title: string,
  staged = false,
  server = false,
  world?: string
): string {
  const options = titleOptions(title)
  if (!server && world)
    return t("content:_trn_worlds.added_to_world", {
      name: title,
      world,
      interpolation: { escapeValue: false }
    })
  if (!server && staged)
    return t("notifications:_trn_datapack_downloaded", options)
  return t("notifications:_trn_addon_installed", options)
}

export function addonInstallFailure(t: TypedTFunction, title: string): string {
  return t("notifications:_trn_addon_install_failed", titleOptions(title))
}

export function addonDownloadingToServer(
  t: TypedTFunction,
  title: string
): string {
  return t(
    "notifications:_trn_addon_downloading_to_server",
    titleOptions(title)
  )
}
