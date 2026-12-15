import { configDefaults, defineConfig } from "vitest/config"
import { fileURLToPath } from "node:url"
import {
  assertBuiltAfterSources,
  assertEveryConfigRuns,
  assertNoMachinePaths,
  assertOneProjectPerFile
} from "../../scripts/vitestGuards.mjs"
import dom from "./vitest.dom.config.mjs"

// Two projects: "dom" runs `*.dom.test.ts(x)` in jsdom against the built
// @gd/ui and @gd/i18n, "node" runs every other test. Pick one with
// `--project <name>`; `--config vitest.dom.config.mjs` skips the checks below.
const domProjects = [["vitest.dom.config.mjs", dom]]

const root = fileURLToPath(new URL(".", import.meta.url))
const repository = fileURLToPath(new URL("../..", import.meta.url))
const ignored = [...configDefaults.exclude, "**/dist/**"]
const nodeInclude = [
  "packages/**/*.{test,spec}.{ts,tsx}",
  "e2e-tests/**/*.test.ts"
]

assertOneProjectPerFile(
  root,
  domProjects.map(([, config]) => config.test),
  ignored
)
assertEveryConfigRuns(
  root,
  domProjects.map(([file]) => file),
  { "vitest.account-integration.config.mjs": "pnpm test:account-contract" }
)
assertNoMachinePaths(
  root,
  [
    ...nodeInclude,
    ...domProjects.flatMap(([, config]) => config.test.include),
    "packages/**/*.integration.ts",
    "packages/**/*.fixture.{ts,tsx}",
    "vitest.*.mjs"
  ],
  ignored
)
assertBuiltAfterSources(
  repository,
  [
    {
      output: "packages/i18n/dist/index.js",
      sources: [
        "packages/i18n/*.{ts,json}",
        "packages/i18n/{locale,src}/**/*.{ts,tsx,json}"
      ],
      ignore: ["packages/i18n/{package,tsconfig}.json", "**/*.test.*"]
    },
    {
      output: "packages/ui/dist/ui.es.js",
      sources: ["packages/ui/src/**/*"],
      ignore: ["**/*.test.*"]
    }
  ],
  "pnpm exec turbo run build --filter @gd/i18n --filter @gd/ui"
)

export default defineConfig({
  oxc: { jsx: { runtime: "classic" } },
  // solid-js must resolve to its browser build so effects run under jsdom
  resolve: {
    conditions: ["browser"],
    alias: {
      "@": fileURLToPath(new URL("./packages/mainWindow/src", import.meta.url))
    }
  },
  // Same rule as mainWindow's vite.config.mjs: theme package assets are never
  // inlined as data: URIs, however small.
  build: {
    assetsInlineLimit: (filePath) =>
      /[\\/]packages[\\/]ui[\\/]themes[\\/]/.test(filePath) ? false : undefined
  },
  test: {
    projects: [
      {
        test: {
          name: "node",
          environment: "node",
          globals: true,
          server: { deps: { inline: [/solid-js/] } },
          // Built-in theme CSS is read with ?raw; by default vitest empties .css modules.
          css: { include: [/packages\/ui\/themes\/.*\.css/] },
          // Playwright specs are `*.spec.ts` and stay out of vitest; the mock
          // server's own unit tests are `*.test.ts` and run here.
          include: nodeInclude,
          exclude: [
            ...ignored,
            "e2e-tests/**/*.spec.ts",
            "**/playwright-report/**",
            "**/test-results/**",
            ...domProjects.flatMap(([, config]) => config.test.include)
          ]
        }
      },
      ...domProjects.map(([file]) => `./${file}`)
    ]
  }
})
