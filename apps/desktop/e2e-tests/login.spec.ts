import { byTestId, TEST_IDS } from "./helpers/selectors.js"
import { expect, test } from "./fixtures/index.js"
import { getActualPath } from "./tests_helpers.js"

// The `authenticatedApp` fixture has its own 180s setup budget; these tests
// only read the state it produced.
test.describe("Authenticated app", () => {
  test("lands on the library after a full device-code enrollment", async ({
    authenticatedApp
  }) => {
    const { page, pageErrors } = authenticatedApp
    // `pageErrors` is worker-scoped and already holds errors from earlier spec
    // files, so only count the errors this test adds.
    const inheritedErrorCount = pageErrors.length

    expect(getActualPath(page.url())).toBe("/library")
    await expect(page.locator(byTestId(TEST_IDS.libraryRoot))).toBeVisible()
    expect(pageErrors.slice(inheritedErrorCount)).toEqual([])
  })

  test("walked the whole Microsoft chain rather than skipping it", async ({
    authenticatedApp
  }) => {
    // Enrollment must go through the mock IdP, not a seeded account.
    const seen = authenticatedApp.harness.mock.requests()

    expect(seen).toContain("GET /ms/consumers/oauth2/v2.0/devicecode")
    expect(seen).toContain("POST /ms/consumers/oauth2/v2.0/token")
    expect(seen).toContain("POST /xbl/user/authenticate")
    expect(seen).toContain("POST /xsts/xsts/authorize")
    expect(seen).toContain("POST /mc/authentication/login_with_xbox")
    expect(seen).toContain("GET /mc/entitlements/mcstore")
    expect(seen).toContain("GET /mc/minecraft/profile")
  })

  test("exchanged the provisioned GDL token", async ({ authenticatedApp }) => {
    expect(authenticatedApp.harness.mock.requests()).toContain(
      "POST /gdl/v1/auth/token"
    )
  })

  test("reached the real backend for the user profile", async ({
    authenticatedApp
  }) => {
    test.skip(
      authenticatedApp.harness.mode === "standalone",
      "needs TEST_BASE_API and E2E_INTERNAL_AUTH_TOKEN to reach api-test"
    )

    expect(authenticatedApp.harness.mock.requests()).toContain(
      "GET /gdl/v1/users/user"
    )
  })
})

test("guests can reach the library after accepting terms without enrolling", async ({
  freshApp
}) => {
  const { page, harness, pageErrors } = freshApp
  const guest = page.getByTestId("continue-as-guest")
  await page.getByTestId(TEST_IDS.welcomeContinue).click()
  await expect(page.getByTestId(TEST_IDS.termsCheckbox)).toBeVisible()
  await expect(guest).toHaveCount(0)
  await page.getByTestId(TEST_IDS.termsCheckbox).click()
  await page.getByTestId(TEST_IDS.termsContinue).click()
  await guest.click()
  await expect(page.getByTestId(TEST_IDS.libraryRoot)).toBeVisible()
  await expect(page.getByTestId("guest-sign-in")).toBeVisible()
  expect(harness.mock.requests()).not.toContain(
    "GET /ms/consumers/oauth2/v2.0/devicecode"
  )
  expect(pageErrors).toEqual([])
})
