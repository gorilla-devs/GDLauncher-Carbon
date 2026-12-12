import { marked } from "marked"

/** Throws on an upstream error response instead of rendering its body. */
export async function loadLegalDocument(url, fetchDocument = fetch) {
  const response = await fetchDocument(url)
  if (!response.ok) {
    throw new Error(`Unable to load legal document (HTTP ${response.status}).`)
  }
  return marked(await response.text())
}
