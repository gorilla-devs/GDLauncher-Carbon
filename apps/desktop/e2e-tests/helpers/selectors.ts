/**
 * The `data-testid` values the e2e suite drives. Before adding one:
 *
 * 1. `Checkbox` and `Radio` from `@gd/ui` drop unknown props, and `Switch`
 *    puts it on a zero-size input: check the running app's DOM.
 * 2. `FilterSidebar`'s `ExpandedPanel` renders twice (docked and flyout); pass
 *    `testAnchors` so only the docked copy carries ids, as `PlatformFilter` does.
 */
export const TEST_IDS = Object.freeze({
  termsCheckbox: "login-terms-checkbox",
  welcomeContinue: "login-welcome-continue",
  termsContinue: "login-terms-continue",
  useDeviceCode: "login-use-device-code",
  deviceCode: "login-device-code",
  gdlSyncAccount: "login-gdl-sync-account",
  libraryRoot: "library-root",
  // The navbar's logo, which goes back to the library from anywhere.
  navbarLogo: "navbar-logo",
  // The navbar's settings gear, the only route to `/settings`.
  navbarSettings: "navbar-settings",
  // "Don't ask again" on `BetaPrompt`: a `TextLink`, which renders a real
  // `<button>` and passes `data-testid` through.
  betaPromptNever: "beta-prompt-never",
  addInstance: "library-add-instance",
  instanceCreationCustomTab: "instance-creation-custom-tab",
  instanceCreationName: "instance-creation-name",
  instanceCreationVersionTrigger: "instance-creation-version-trigger",
  // Prefix only: each loader button appends its key ("vanilla", "forge", ...).
  // Use `byLoader`.
  loaderOption: "instance-creation-loader",
  instanceCreationLoaderVersionTrigger:
    "instance-creation-loader-version-trigger",
  instanceCreationSubmit: "instance-creation-submit",
  instanceTile: "instance-tile",
  instancePlay: "instance-play",
  /** "Play anyway" in the app's "Not enough memory" warning. */
  insufficientMemoryPlayAnyway: "insufficient-memory-play-anyway",
  instanceContextDelete: "instance-context-delete",
  /** The tile context menu's "More options" submenu trigger
   *  (components/Instance/Tile.tsx); hover it to mount the entries below. */
  instanceContextMore: "instance-context-more",
  /** Repair, inside the tile's "More options" submenu. */
  instanceContextRepair: "instance-context-repair",
  confirmInstanceDeletion: "confirm-instance-deletion",
  // The close (X) in ModalLayout's header, on every modal without `noHeader`.
  modalClose: "modal-close",
  // The onboarding wizard has no header: it is dismissed with two "Next"
  // clicks (one step is mounted at a time) and then "Skip".
  onboardingNext: "onboarding-next",
  onboardingSkip: "onboarding-skip",

  // Cache Cleanup (Settings -> General -> "Clean up", and its modal). The
  // scope row ids sit on the modal's `ClickableRow`, not on the
  // `Checkbox` (hazard 1); each row has `data-checked`.
  settingsCacheCleanupOpen: "settings-cache-cleanup-open",
  cacheCleanupScopeGdlauncher: "cache-cleanup-scope-gdlauncher",
  cacheCleanupScopeMinecraft: "cache-cleanup-scope-minecraft",
  cacheCleanupStart: "cache-cleanup-start",
  // Shown only when the cleanup is done.
  cacheCleanupDone: "cache-cleanup-done",

  // The search input on `/search`, expanded or collapsed (one is mounted at
  // a time).
  searchInput: "search-input",
  // Platform filter radios in the search sidebar. Only the docked copy
  // carries the ids (hazard 2).
  searchPlatformCurseforge: "search-platform-curseforge",
  searchPlatformModrinth: "search-platform-modrinth",
  // A search-result row (list or grid view). Combine with `data-project-id`.
  searchResultRow: "search-result-row",
  // The add-on page's main install button. `ModDownloadButton` renders in
  // several places at once; only the page header's copy carries this id.
  addonInstallButton: "addon-install-button",
  // A row in the instance Addons tab, keyed by the mod's base file name via
  // `byModRow`. The name stays the same across enable and disable, since the
  // cached file name never has the `.disabled` suffix.
  modRow: "mod-row",
  // Controls inside a mod row: scope the query to the row first (`byModRow`).
  modRowToggle: "mod-row-toggle",
  modRowDelete: "mod-row-delete",
  modRowUpdate: "mod-row-update",
  // Entries in the Addons tab's right-click menu for a single selection,
  // which also offers the row's actions. `ContextMenuItem` forwards the id to
  // a full-size `<div role="menuitem">`. Open the menu first (right-click a
  // `modRow`); the multi-select menu has no ids.
  addonContextToggle: "addon-context-toggle",
  addonContextDelete: "addon-context-delete",
  // A row in the add-on page's Versions tab, keyed by the file or version id
  // via `byAddonVersionRow`. The list is virtualized, so a row exists only
  // once scrolled into range (see `scrollVersionRowIntoView`).
  addonVersionRow: "addon-version-row",
  // Settings > General's "Potato mode" (`reducedMotion`) toggle, on a wrapping
  // div because the Switch's input has zero size. It has no side effect
  // beyond a CSS class, so it suits the setting-survives-restart test.
  settingsReducedMotionToggle: "settings-reduced-motion-toggle",
  // Settings > General's "Launcher Action on Game Launch" dropdown trigger,
  // and one option in its listbox (on a `<span>` inside `SelectItem`, per
  // hazard 1, with the action in `data-action`).
  settingsLaunchActionSelect: "settings-launch-action-select",
  settingsLaunchActionOption: "settings-launch-action-option",

  // The confirm button on `WindowCloseWarning`, shown when the launcher is
  // closed while a game runs. Only this button finishes the quit.
  windowCloseWarningQuit: "window-close-warning-quit",

  // The Log tab's notice that the running game came from a previous launcher
  // session and has no live log. Shown only for an adopted instance.
  instanceAdoptedNoLiveLog: "instance-adopted-no-live-log",

  // The body of the share preview modal (`modals/SharePreview/index.tsx`),
  // which a gdlauncher://share/<code> link opens. Rendered as soon as the
  // modal opens, before the share loads, so it shows the link reached the app.
  sharePreview: "share-preview",

  // The startup error screen, built with DOM calls in the preload
  // (`showRecoveryScreen`). One screen shows at a time, so the two screen ids
  // never coexist and `recoveryResetDbButton` is shared by both.
  recoveryFatalScreen: "recovery-fatal-screen",
  recoveryBackwardsMigrationScreen: "recovery-backwards-migration-screen",
  // Restart, as the primary button or as a link; absent where only another
  // version can open the database.
  recoveryRetryButton: "recovery-retry-button",
  // "Restore the copy from <date>", present only when the core's refusal
  // (`BACKWARDS_MIGRATION`, `DB_DIVERGED` or `DB_DOWNGRADE_FAILED`) named a
  // backup it can open. Absent from the DOM otherwise, not hidden.
  recoveryRestoreSnapshotButton: "recovery-restore-snapshot-button",
  recoveryResetDbButton: "recovery-reset-db-button",
  // Hidden until `recoveryResetDbButton` is clicked, which then shows the
  // reset question in place of the case (and hides itself with it); only
  // this one resets, and not within the first moment after it appears.
  recoveryResetDbConfirmButton: "recovery-reset-db-confirm-button",
  // The fatal screen's log box: the core's log lines plus the
  // `Database error: <EVENT>` line, so a test can tell which event drove it.
  recoveryErrorDetail: "recovery-error-detail",

  /** The modpack install button in the add-on page header, shown on every
   *  tab. The Versions tab's rows use `modpackVersionDownloadButton`, and the
   *  sticky-header copy has no id (both copies are mounted at once). */
  modpackDownloadButton: "modpack-download-button",
  /** The modpack install button in each Versions tab row. A row can also hold
   *  a server pack button, so this has its own id. Scope it under
   *  `byAddonVersionRow(fileId)`. */
  modpackVersionDownloadButton: "modpack-version-download-button",
  /** The version dropdown's trigger in the change-version modal. Click it to
   *  open the listbox before querying for an option. */
  modpackVersionSelect: "modpack-version-select",
  /** One option in that listbox, with `data-version-id` (a Modrinth version id
   *  or a CurseForge file id). On a `<div>` inside `SelectItem`, per hazard 1. */
  modpackVersionOption: "modpack-version-option",
  modpackVersionUpdateConfirm: "modpack-version-update-confirm",
  /** Instance Settings, modpack block. `unlock` shows only while the instance
   *  is locked; there is no way to lock it again. */
  instanceSettingsUnlock: "instance-settings-unlock",
  instanceSettingsUnpair: "instance-settings-unpair",
  instanceSettingsChangeVersion: "instance-settings-change-version",
  /** Opens the instance page's overflow menu, where Repair lives. On the
   *  `Button` inside `DropdownMenuTrigger`. */
  instanceMenuTrigger: "instance-menu-trigger",
  /** Repair in the instance page's overflow menu (not the Settings tab).
   *  Open the menu first (`instanceMenuTrigger`). */
  instanceMenuRepair: "instance-menu-repair",
  repairModpackConfirm: "repair-modpack-confirm",
  /** The Repair dialog's block for an unfinished install or update
   *  (`RepairModpack/index.tsx`), shown instead of nothing pending. */
  repairPendingSetup: "repair-pending-setup",
  /** The Repair dialog's message that Repair waits while the instance is
   *  launching, running or being deleted (`RepairModpack/index.tsx`), shown
   *  with Confirm disabled when nothing is pending. On a plain `<p>`. */
  repairBusy: "repair-busy",
  /** "Cancel it and keep the installed version" in that block, shown only
   *  for a change that never started applying (`can_cancel`). On a `@gd/ui`
   *  `Button`. */
  repairCancelPending: "repair-cancel-pending",
  /** The repair preview's counts: one `<div>` per non-zero `RepairCounts`
   *  bucket, with no id per row, so match the block's text. */
  repairAdvanced: "repair-advanced",
  repairContent: "repair-content",
  repairPreviewCounts: "repair-preview-counts",
  /** Opens Advanced: the dialog widens into tabs of pack files. A file's
   *  row sits in its tab's panel, mounted (and hidden) before it opens. */
  repairAdvancedToggle: "repair-advanced-toggle",
  /** Closes Advanced, back to the summary in full sentences. */
  repairAdvancedClose: "repair-advanced-close",
  /** One file row in Advanced's Changes or Kept tab. Narrow it by the name
   *  span's `title`, which holds the full path; its verdict is the element
   *  with `data-file-note`. */
  repairPreviewEntry: "repair-preview-entry",
  /** The label of the re-enable-disabled-mods checkbox (the `Checkbox` itself
   *  forwards no props, hazard 1). Pressing the label toggles it. */
  repairReenableCheckbox: "repair-reenable-checkbox",
  // The confirm button on `Confirmation`, registered for both
  // `unlock_confirmation` and `unpair_confirmation`. Only unpair opens it, as
  // the unlock button acts directly.
  confirmUnpairConfirm: "confirm-unpair-confirm",
  /** The Addons tab's "Add Addons" button, which `Tabs/Addons/index.tsx`
   *  disables while the instance's modpack is locked. */
  addonsAddButton: "addons-add-button",

  /** One world in the Worlds tab's list; its folder name is in
   *  `data-world-name`, since the label can be the world's own title. */
  worldEntry: "world-entry",
  /** Delete among the selected world's own actions, in the Worlds tab. */
  worldDelete: "world-delete",
  worldDeletionConfirm: "world-deletion-confirm",
  worldDeletionDontAsk: "world-deletion-dont-ask",
  settingsWorldDeletionWarning: "settings-world-deletion-warning",

  /** `AddonTypeDropdown`'s trigger, the search page's content-type filter.
   *  Clicking it can show the one-time search syntax tip (see
   *  `dismissSearchOnboardingTip`). Then use `byAddonTypeOption`. */
  addonTypeDropdownTrigger: "addon-type-dropdown-trigger",
  /** One option in that dropdown, with its `FEUnifiedSearchType` in
   *  `data-addon-type` (`"shader"`, `"resourcePack"`, ...), not the plural
   *  `AddonType`. Open the dropdown first; use `byAddonTypeOption`. */
  addonTypeDropdownOption: "addon-type-dropdown-option",

  /** "Continue anyway" on `ShaderLoaderSetup`'s first step, shown instead of
   *  a direct install when the instance has no shader loader. It installs only
   *  the shader file. */
  shaderLoaderContinueAnyway: "shader-loader-continue-anyway"
})

export function byTestId(id: string): string {
  return `[data-testid="${id}"]`
}

/** An element carrying a stable theme hook, `data-gdl="… name …"`. */
export function byHook(name: string): string {
  return `[data-gdl~="${name}"]`
}

/** A theme tile on the Appearance page, located by the theme id. */
export function byThemeTile(id: string): string {
  return byTestId(`theme-tile-${id}`)
}

/** The warning icon of an installed theme's tile, by the theme's folder name. */
export function byThemeWarning(id: string): string {
  return byTestId(`theme-warning-${id}`)
}

/** The open-folder icon of an installed theme's tile. */
export function byThemeOpenFolder(id: string): string {
  return byTestId(`theme-open-folder-${id}`)
}

/** The remove icon of an installed theme's tile (not on a misnamed folder). */
export function byThemeRemove(id: string): string {
  return byTestId(`theme-remove-${id}`)
}

/** An instance tile located by the name the test gave it. */
export function byInstanceName(name: string): string {
  return `[data-testid="instance-tile"][data-instance-name="${name}"]`
}

/** A modloader picker button located by its key ("vanilla", "forge", ...). */
export function byLoader(key: string): string {
  return byTestId(`${TEST_IDS.loaderOption}-${key}`)
}

/**
 * A mod row in the instance Addons tab, by the mod's base file name. Scope
 * queries under it to reach the row's controls.
 */
export function byModRow(filename: string): string {
  return `[data-testid="${TEST_IDS.modRow}"][data-mod-filename="${filename}"]`
}

/**
 * A version row on an add-on page's Versions tab, by its CurseForge file id
 * or Modrinth version id. Its one `<button>` installs that build.
 */
export function byAddonVersionRow(fileId: string): string {
  return `[data-testid="${TEST_IDS.addonVersionRow}"][data-file-id="${fileId}"]`
}

/**
 * One option in the change-version modal's listbox, located by the
 * platform's own version id (a Modrinth version id or a CurseForge file id).
 * Click `TEST_IDS.modpackVersionSelect` first.
 */
export function byModpackVersionOption(versionId: string): string {
  return `[data-testid="${TEST_IDS.modpackVersionOption}"][data-version-id="${versionId}"]`
}

/**
 * One option in Settings > General's launch-action listbox, located by the
 * action value ("none", "minimizeWindow", "closeWindow", "hideWindow",
 * "quitApp"). Click `TEST_IDS.settingsLaunchActionSelect` first.
 */
export function byLaunchActionOption(action: string): string {
  return `[data-testid="${TEST_IDS.settingsLaunchActionOption}"][data-action="${action}"]`
}

/**
 * One option in `AddonTypeDropdown`'s listbox, by its `FEUnifiedSearchType`.
 * Click `TEST_IDS.addonTypeDropdownTrigger` first.
 */
export function byAddonTypeOption(searchType: string): string {
  return `[data-testid="${TEST_IDS.addonTypeDropdownOption}"][data-addon-type="${searchType}"]`
}
