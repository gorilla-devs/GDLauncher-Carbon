import { expect, test } from "./fixtures/index.js"
import { getActualPath } from "./tests_helpers.js"

test.describe("Init", () => {
  test("starts without a fatal crash and titles the window", async ({
    freshApp
  }) => {
    const { page, pageErrors } = freshApp

    await page.waitForSelector("#root")

    // The startup error screen covers the app entirely, so its absence is
    // the real assertion — #root renders either way. Checked once the login
    // page shows, when the core's startup result is in.
    await expect(page.locator("#auth-flow")).toBeVisible()
    await expect(
      page.locator("#appFatalCrash [data-recovery-screen]")
    ).toHaveCount(0)
    expect(await page.title()).toBe("GDLauncher Carbon")
    // An uncaught exception the window's error handlers miss draws no
    // screen, so this is what catches it.
    expect(pageErrors).toEqual([])
  })

  test("renders the login page when no account exists", async ({
    freshApp
  }) => {
    const { page } = freshApp

    expect(getActualPath(page.url())).toBe("/")
    await expect(page.locator("#auth-flow")).toBeVisible()
  })
})
