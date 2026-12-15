import { builtinModules } from "module"
import { resolve } from "path"
import os from "os"
import { copyFileSync, mkdirSync } from "fs"
import { defineConfig, loadEnv } from "vite"
import { sentryVitePlugin } from "@sentry/vite-plugin"
import { appVersion } from "@gd/config"
import { dirname } from "path"
import { fileURLToPath } from "url"

const __dirname = dirname(fileURLToPath(import.meta.url))

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, resolve(__dirname, "../../../../"), "")
  const isDev = mode === "development"

  const definitions = {
    __APP_VERSION__: JSON.stringify(appVersion),
    __SHOWCASE_MODE__: JSON.stringify(
      process.env.VITE_SHOWCASE_MODE === "true"
    ),
    // Set only by the `build:*-e2e` scripts. `--gdl_e2e_update_feed` is read by
    // this process, so without this gate shipped builds would let the command
    // line point auto-update at any server.
    __E2E_BUILD__: JSON.stringify(process.env.GDL_E2E_BUILD === "true")
  }

  if (isDev) {
    definitions["import.meta.env.RUNTIME_PATH"] = JSON.stringify(
      env.RUNTIME_PATH
    )
  }

  return {
    root: __dirname,
    plugins: [
      {
        // The ad page is loaded from disk by the ad WebContentsView.
        name: "copy-adview-page",
        writeBundle() {
          const out = resolve(__dirname, "../../dist/main/adview")
          mkdirSync(out, { recursive: true })
          copyFileSync(
            resolve(__dirname, "adView/page/index.html"),
            resolve(out, "index.html")
          )
        }
      },
      // Put the Sentry vite plugin after all other plugins
      sentryVitePlugin({
        org: "gorilladevs-inc",
        project: "gdlauncher-app-vite-main",
        authToken: process.env.SENTRY_AUTH_TOKEN,
        release: {
          name: appVersion,
          dist: os.platform()
        },
        sourcemaps: {
          assets: "./**"
        }
      })
    ],
    envDir: resolve(__dirname, "../../../../"),
    resolve: {
      alias: {
        electron: "@overwolf/ow-electron"
      },
      // Electron main runs in Node; drop the "browser" mainField so the
      // object-form `browser` package.json remap isn't honored. Without
      // this, @opentelemetry/instrumentation's Node platform file (pulled in
      // by @sentry/electron v7 → @sentry/node → SentryNodeFetchInstrumentation)
      // gets swapped for a browser stub that lacks `enable()`, throwing
      // "(intermediate value).enable is not a function" during Sentry.init.
      mainFields: ["module", "jsnext:main", "jsnext"],
      conditions: ["node"]
    },
    define: definitions,
    test: {
      globals: true,
      environment: "node",
      setupFiles: "./setupVitest.ts"
    },
    build: {
      outDir: "../../dist/main",
      lib: {
        entry: "index.ts",
        formats: ["cjs"],
        fileName: () => "[name].cjs"
      },
      minify: process.env./* from mode option */ NODE_ENV === "production",
      emptyOutDir: true,
      rolldownOptions: {
        external: [
          "electron",
          "@overwolf/ow-electron",
          ...builtinModules,
          ...builtinModules.map((m) => `node:${m}`)
          // ...Object.keys(pkg.dependencies || {}),
        ]
      },
      sourcemap: true
    }
  }
})
