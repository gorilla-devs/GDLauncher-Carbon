import { configDefaults, defineConfig } from "vitest/config"
import solid from "vite-plugin-solid"
import { fileURLToPath } from "node:url"
import {
  assertEveryConfigRuns,
  assertNoMachinePaths
} from "../../scripts/vitestGuards.mjs"

// `pnpm test:unit` runs every website unit test file once, in jsdom with the
// Solid compiler. Tests under scripts/ use node:test and run after these with
// `node --test "scripts/**/*.test.mjs"`. Use Vite 6 for both
// Vitest and Astro.
const nodeTestFiles = "scripts/**/*.test.mjs"

const root = fileURLToPath(new URL(".", import.meta.url))
const ignored = [...configDefaults.exclude, "**/dist/**"]

assertEveryConfigRuns(root, [], {})
assertNoMachinePaths(root, ["**/*.{test,spec}.*", "vitest.*.mjs"], ignored)

export default defineConfig({
  envDir: false,
  plugins: [solid({ hot: false })],
  resolve: {
    alias: {
      "solid-js/web": fileURLToPath(
        new URL("../../node_modules/solid-js/web/dist/dev.js", import.meta.url)
      ),
      "solid-js": fileURLToPath(
        new URL("../../node_modules/solid-js/dist/dev.js", import.meta.url)
      )
    }
  },
  test: {
    name: "website",
    environment: "jsdom",
    include: ["**/*.{test,spec}.?(c|m)[jt]s?(x)"],
    exclude: [...ignored, nodeTestFiles],
    server: { deps: { inline: [/solid-js/] } }
  }
})
