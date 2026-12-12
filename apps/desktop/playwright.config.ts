import type { PlaywrightTestConfig } from "@playwright/test"

/**
 * Read environment variables from file.
 * https://github.com/motdotla/dotenv
 */
// require('dotenv').config();

/**
 * See https://playwright.dev/docs/test-configuration.
 */
const config: PlaywrightTestConfig = {
  testDir: "./e2e-tests",
  /* `e2e-tests/` also holds vitest unit tests (`*.test.ts`). Collecting them
     here makes the two `expect` implementations collide, so only Playwright
     specs are matched. */
  testMatch: "**/*.spec.ts",
  /* Resolves the seeded version matrix once per run and passes it to the
     workers through process.env (e2e-tests/globalSetup.ts). */
  globalSetup: "./e2e-tests/globalSetup.ts",
  /* Time one test body may take: a full install and launch can need most of
     it. Fixture setup has its own budget (e2e-tests/fixtures/index.ts). */
  timeout: 15 * 60 * 1000,
  /* Kept below the workflow's timeout-minutes, so a stuck run ends here with
     a report instead of being killed by the runner with no results. */
  globalTimeout: 90 * 60 * 1000,
  expect: {
    /**
     * Maximum time expect() should wait for the condition to be met.
     * For example in `await expect(locator).toHaveText();`
     */
    timeout: 15000
  },
  /* Run tests in files in parallel */
  fullyParallel: false,
  /* Fail the build on CI if you accidentally left test.only in the source code. */
  forbidOnly: !!process.env.CI,
  /* The suite drives real services (meta.gdl.gg, Mojang's CDNs, CurseForge,
     Modrinth); two retries absorb throttling and dropped downloads. A real
     breakage fails all three attempts. Retried tests are reported as flaky: a
     rising count means something is degrading. */
  retries: 2,
  /* One worker, for correctness; do not make it conditional. The specs rely
     on running in alphabetical order through one worker (see
     fixtures/installedInstance.ts), and parallel workers saturate the network
     with real downloads, which fails runs without making them much faster. */
  workers: 1,
  /* Reporter to use. See https://playwright.dev/docs/test-reporters */
  reporter: "html",
  /* Shared settings for all the projects below. See https://playwright.dev/docs/api/class-testoptions. */
  use: {
    /* Bounded, so an action on a missing element fails instead of hanging the
       whole test and skipping its `finally`, which would leave a modal open
       over the shared app. 60s is above the longest explicit waits
       (fixtures/login.ts). */
    actionTimeout: 60_000,
    /* Base URL to use in actions like `await page.goto('/')`. */
    // baseURL: 'http://localhost:3000',

    /* Capture screenshot on failure */
    screenshot: "only-on-failure",

    /* Collect trace when retrying the failed test. See https://playwright.dev/docs/trace-viewer */
    trace: {
      mode: "retain-on-failure",
      screenshots: true,
      snapshots: true,
      sources: true
    }
  },

  /* Folder for test artifacts such as screenshots, videos, traces, etc. */
  outputDir: "test-results/"

  /* Run your local dev server before starting the tests */
  // webServer: {
  //   command: 'npm run start',
  //   port: 3000,
  // },
}

export default config
