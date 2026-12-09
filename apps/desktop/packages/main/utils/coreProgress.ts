// In the order the core prints them: it announces UpdatingData while it
// opens the database, before the terms check.
const PROGRESS: Record<string, number> = {
  UpdatingData: 5,
  VerifyingTermsAndPrivacy: 10,
  LoadAndMigrate: 20,
  RefreshMSAuth: 35,
  XboxAuth: 50,
  McLogin: 65,
  MCEntitlements: 77,
  McProfile: 88,
  AccountRefreshComplete: 95,
  LaunchBackgroundTasks: 100
}

/** The loading bar value for a startup step; an unknown step leaves it where it was. */
export const coreProgress = (last: number | null, event: string): number =>
  PROGRESS[event] ?? last ?? 0
