import { afterEach, expect, it, vi } from "vitest"
import { render } from "solid-js/web"

const io = vi.hoisted(() => ({ news: {} as any }))
vi.mock("@/utils/news", () => ({ useNews: () => io.news }))
vi.mock("@/managers/NavigationManager", () => ({
  useGDNavigate: () => ({ navigate: vi.fn() })
}))
vi.mock("@gd/i18n", () => ({ Trans: (p: any) => <span>{p.key}</span> }))
vi.mock("@gd/ui", () => ({
  News: () => <div data-testid="carousel" />,
  Skeleton: {
    newsCarousel: () => <div data-testid="skeleton" />,
    news: () => <div data-testid="skeleton" />
  }
}))

const { default: NewsTab } = await import("./NewsTab")

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  document.body.textContent = ""
})
const mount = () => {
  const root = document.createElement("div")
  document.body.append(root)
  dispose = render(() => <NewsTab />, root)
  return root
}

it("shows the placeholders while the news loads", () => {
  io.news = { isPending: true, data: undefined }
  const root = mount()
  expect(root.querySelector('[data-testid="skeleton"]')).not.toBeNull()
  expect(root.textContent).not.toContain("news:_trn_news_empty")
})

it.each([
  ["no news", { isPending: false, data: [] }],
  [
    "news that could not be read",
    { isPending: false, isError: true, data: undefined }
  ]
])("says there is no news for %s, without placeholders", (_, news) => {
  io.news = news
  const root = mount()
  expect(root.textContent).toContain("news:_trn_news_empty")
  expect(root.querySelector('[data-testid="skeleton"]')).toBeNull()
})
