/** `Mod.addon_type` value for worlds. */
const WORLDS = "worlds"

/**
 * Disabling appends `.disabled` to the name, which does not work for worlds:
 * Minecraft still lists the renamed folder and the scanner sees a new world.
 */
export const supportsEnableToggle = (addonType: string): boolean =>
  addonType !== WORLDS

/**
 * Only worlds: their save data cannot be recovered, while other addons can be
 * reinstalled, so asking for all would train users to click through.
 */
export const requiresDeletionConfirmation = (addonType: string): boolean =>
  addonType === WORLDS
