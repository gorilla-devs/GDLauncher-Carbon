import { configDefaults, defineConfig } from "vitest/config"
import solid from "vite-plugin-solid"
import { fileURLToPath } from "node:url"
import {
  assertEveryConfigRuns,
  assertNoMachinePaths
} from "../../scripts/vitestGuards.mjs"

// Node runs the script tests as part of test:unit. The Worker suite runs
// separately with test:worker because it requires a production build.
const nodeTestFiles = ["scripts/**/*.test.mjs", "tests/worker.test.mjs"]

const root = fileURLToPath(new URL(".", import.meta.url))
const ignored = [...configDefaults.exclude, "**/dist/**", "**/.cloudflare/**"]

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
    exclude: [...ignored, ...nodeTestFiles],
    server: { deps: { inline: [/solid-js/] } }
  }
})
