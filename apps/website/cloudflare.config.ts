import { defineConfig } from "cf/config"

export default defineConfig({
  worker: {
    name: "gdlauncher-website",
    compatibilityDate: "2026-12-01",
    compatibilityFlags: ["nodejs_compat"],
    assets: { htmlHandling: "drop-trailing-slash" }
  }
})
