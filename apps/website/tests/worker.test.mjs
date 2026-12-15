import assert from "node:assert/strict"
import { after, before, test } from "node:test"
import { preview } from "astro"
import { JSDOM } from "jsdom"
import { LOCALES, DEFAULT_LOCALE } from "../src/lib/i18n/constants.ts"

let worker
let origin
before(async () => {
  worker = await preview({ server: { host: "127.0.0.1", port: 0 } })
  origin = `http://127.0.0.1:${worker.server.address().port}`
})
after(async () => worker?.stop())

async function request(path, status = 200) {
  const response = await fetch(origin + path, { redirect: "manual" })
  assert.equal(response.status, status, path)
  return response
}

test("directory URLs keep the Pages redirect direction and query string", async () => {
  for (const path of ["/docs", "/guides", "/ja/docs/installation", "/blog"]) {
    const response = await request(path + "?source=link", 307)
    const target = new URL(response.headers.get("location"), origin)
    assert.equal(target.href, origin + path + "/?source=link")
    await request(target.pathname + target.search)
  }
})

test("localized static pages take precedence over the addon routes", async () => {
  for (const locale of LOCALES) {
    const prefix = locale === DEFAULT_LOCALE ? "" : "/" + locale
    for (const path of ["/docs/installation", "/blog/best-modpacks-2026"]) {
      const html = await (await request(prefix + path + "/")).text()
      assert.ok(
        html.includes(
          `rel="canonical" href="https://gdlauncher.com${prefix}${path}"`
        ),
        prefix + path
      )
    }
  }
})

test("guide headings keep a space before the highlighted word", async () => {
  for (const [path, title] of [
    ["/guides", "Minecraft Modding Guides"],
    ["/es/guides", "Guías de modding de Minecraft"]
  ]) {
    const html = await (await request(path + "/")).text()
    const heading = JSDOM.fragment(html).querySelector("h1")
    assert.equal(heading?.textContent.trim().replace(/\s+/g, " "), title, path)
  }
})

test("both addon platforms render on demand and unknown slugs return 404", async () => {
  for (const path of [
    "/mods/modrinth/fabric-api",
    "/pt-BR/mods/curseforge/geckolib"
  ]) {
    const html = await (await request(path)).text()
    assert.ok(
      html.includes(`rel="canonical" href="https://gdlauncher.com${path}"`),
      path
    )
  }
  await request("/mods/modrinth/gdl-missing-test-addon", 404)
  await request("/xx/mods/modrinth/fabric-api", 404)
  await request("/download/unknown", 404)
  await request("/missing-page", 404)
})

test("legacy blog URLs redirect permanently", async () => {
  for (const slug of ["best-shaders", "best-modpacks"]) {
    const response = await request(`/blog/${slug}-2025`, 301)
    assert.equal(
      new URL(response.headers.get("location"), origin).pathname,
      `/blog/${slug}-2026`
    )
  }
})

test("RSS and sitemap keep the public URLs", async () => {
  const rss = await (await request("/rss.xml")).text()
  assert.match(rss, /https:\/\/gdlauncher\.com\/blog\/best-modpacks-2026\//)
  const sitemap = await (await request("/sitemap-index.xml")).text()
  assert.ok(sitemap.includes("https://gdlauncher.com/sitemap-0.xml"))
})

test("English share links have no locale prefix", async () => {
  // English has always lived at the root. The Pages route list also
  // excluded /en, so it must not become a second public URL.
  await request("/en/instance-share/example", 404)
})

test("static assets retain immutable cache headers", async () => {
  const html = await (await request("/")).text()
  const stylesheet = html.match(/href="(\/_astro\/[^"]+\.css)"/)
  assert.ok(stylesheet)
  const response = await request(stylesheet[1])
  assert.match(response.headers.get("cache-control"), /immutable/)
})
