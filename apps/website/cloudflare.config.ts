import { defineConfig } from "cf/config"

export default defineConfig({
  worker: {
    name: "gdlauncher-website",
    compatibilityDate: "2026-12-01",
    compatibilityFlags: ["nodejs_compat"],
    // Pages redirected directory URLs to their trailing-slash form with a 308.
    // Keep serving those URLs directly for visitors with cached redirects.
    assets: { htmlHandling: "auto-trailing-slash" }
  }
})
