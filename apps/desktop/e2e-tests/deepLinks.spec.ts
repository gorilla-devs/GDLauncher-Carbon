/**
 * Protocol links keep reaching a running launcher after the user clicks an
 * ordinary link in it (main cancels that navigation), and a real reload hands
 * the queue to the new document.
 *
 * Playwright is never told the navigation was cancelled, so after a link click
 * every auto-waiting action times out: only non-waiting calls are used here.
 */

import type { ElectronApplication, Locator, Page } from "playwright"
import { expect, test } from "./fixtures/index.js"
import { byTestId, TEST_IDS } from "./helpers/selectors.js"

const PLAIN_LINK = "https://example.invalid/"
const SHARE_LINK = "gdlauncher://share/FIXTURE"
const LINK_ID = "e2e-plain-link"

/** Records shell.openExternal calls instead of opening a browser. */
async function stubOpenExternal(app: ElectronApplication) {
  await app.evaluate(({ shell }) => {
    const opened: string[] = []
    ;(globalThis as { __e2eOpenedExternal?: string[] }).__e2eOpenedExternal =
      opened
    shell.openExternal = async (url: string) => {
      opened.push(url)
    }
  })
}

function openedExternal(app: ElectronApplication) {
  return app.evaluate(
    () =>
      (globalThis as { __e2eOpenedExternal?: string[] }).__e2eOpenedExternal ??
      []
  )
}

/**
 * A real mouse click that does not wait on navigations: `force` skips the
 * wait for a pending one, which a cancelled link click leaves behind, and
 * `noWaitAfter` the wait for one this click requests.
 */
function clickWithoutNavigationWait(locator: Locator) {
  return locator.click({ force: true, noWaitAfter: true })
}

/** Left-clicks a plain, target-less link the way rendered markdown has them. */
async function clickPlainLink(page: Page) {
  await page.evaluate(
    ({ id, href }) => {
      document.getElementById(id)?.remove()
      const link = document.createElement("a")
      link.id = id
      link.href = href
      link.textContent = "Join our Discord"
      Object.assign(link.style, {
        position: "fixed",
        top: "8px",
        left: "8px",
        zIndex: "2147483647",
        padding: "8px",
        background: "white",
        color: "black"
      })
      document.body.appendChild(link)
    },
    { id: LINK_ID, href: PLAIN_LINK }
  )
  await clickWithoutNavigationWait(page.locator(`#${LINK_ID}`))
}

/** Waits for visibility through `isVisible()`, which does not wait on
 *  navigations, instead of `toBeVisible()`, which does. */
function expectVisibility(locator: Locator, visible: boolean) {
  return expect.poll(() => locator.isVisible()).toBe(visible)
}

/**
 * Marks the current document. The mark surviving a link click proves the
 * page did not reload.
 */
function markDocument(page: Page) {
  return page.evaluate(() => {
    ;(window as { __e2eDocumentMark?: boolean }).__e2eDocumentMark = true
  })
}

function isMarkedDocument(page: Page) {
  return page.evaluate(
    () => (window as { __e2eDocumentMark?: boolean }).__e2eDocumentMark
  )
}

/** What the single-instance lock delivers when a website opens a link. */
async function openDeepLink(app: ElectronApplication, url: string) {
  await app.evaluate(({ app: electronApp }, link) => {
    electronApp.emit("second-instance", {}, ["gdlauncher", link])
  }, url)
}

test.describe("deep links", () => {
  test("a share link opens its preview after an in-app link click, and again after a reload", async ({
    freshApp
  }) => {
    const { app, page } = freshApp
    const authFlow = page.locator("#auth-flow")
    const preview = page.locator(byTestId(TEST_IDS.sharePreview))

    await expect(authFlow).toBeVisible({ timeout: 120_000 })
    await stubOpenExternal(app)

    await test.step("an in-app link opens in the browser and the page stays", async () => {
      await markDocument(page)
      await clickPlainLink(page)
      await expect.poll(() => openedExternal(app)).toEqual([PLAIN_LINK])
      expect(await isMarkedDocument(page)).toBe(true)
      await expectVisibility(authFlow, true)
    })

    await test.step("a share link opened afterwards shows its preview", async () => {
      await openDeepLink(app, SHARE_LINK)
      await expectVisibility(preview, true)
    })

    await test.step("close the preview so the reload starts from a URL without the modal param", async () => {
      // An open modal is written to the URL, which a reload keeps. Close it so
      // the reload does not start on a URL that names the preview.
      const close = page.locator(byTestId(TEST_IDS.modalClose)).last()
      await expectVisibility(close, true)
      // Dispatched rather than clicked: the modal may still be playing its
      // enter animation, and a forced click aims at wherever the button was
      // a moment ago. dispatchEvent does not wait on navigations either.
      await close.dispatchEvent("click")
      await expectVisibility(preview, false)
    })

    await test.step("after a reload, the same sequence still works", async () => {
      await page.reload()
      // The reload committed, so auto-waiting works again until the next
      // link click.
      await expect(authFlow).toBeVisible({ timeout: 120_000 })
      await expect(preview).toBeHidden()
      await markDocument(page)
      await clickPlainLink(page)
      await expect
        .poll(() => openedExternal(app))
        .toEqual([PLAIN_LINK, PLAIN_LINK])
      expect(await isMarkedDocument(page)).toBe(true)
      await openDeepLink(app, SHARE_LINK)
      await expectVisibility(preview, true)
    })

    expect(await openedExternal(app)).toEqual([PLAIN_LINK, PLAIN_LINK])
  })
})
