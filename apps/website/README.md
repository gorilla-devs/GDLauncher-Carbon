# GDLauncher website

The site uses Astro 7 and Solid 1. Cloudflare Workers serves matching static
assets first. Astro renders addon details, share previews and download
redirects on demand. Cloudflare serves directory indexes at URLs ending
in a slash to preserve existing Pages redirects. Astro keeps the original
canonical URLs and on-demand routes without a trailing slash.

## Local development

Use the repository's Node and pnpm versions. Install dependencies with
`pnpm install --frozen-lockfile` from the workspace root. In this directory,
set `ENDERIUM_API_BASE` as shown in `.env.example` before building. The
newsletter and share preview use this value at build time. The CurseForge
key is only needed to refresh the addon data.

Run these commands from this directory.

| Command            | Purpose                                                        |
| ------------------ | -------------------------------------------------------------- |
| `pnpm dev`         | Start the development server                                   |
| `pnpm check`       | Check Astro components and TypeScript                          |
| `pnpm test:unit`   | Run the component, logic and script tests                      |
| `pnpm build`       | Build the Worker and static assets in `.cloudflare/output/v1/` |
| `pnpm test:worker` | Run routing tests against the latest local build               |
| `pnpm preview`     | Serve the built site locally with the Workers runtime          |

Rebuild after changing source files or the API base. The Worker tests start
and stop their own loopback server and require no Cloudflare account.

## Credit

This theme is based on [Bear Blog](https://github.com/HermanMartinus/bearblog/).
