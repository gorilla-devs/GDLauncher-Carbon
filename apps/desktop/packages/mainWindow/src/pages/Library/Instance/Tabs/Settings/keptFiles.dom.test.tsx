import { afterEach, expect, it, vi } from "vitest"
import { render } from "solid-js/web"

const io = vi.hoisted(() => ({
  files: undefined as string[] | undefined,
  asked: [] as unknown[],
  opened: [] as unknown[][]
}))
vi.mock("@/utils/rspcClient", () => ({
  rspc: {
    createQuery: (options: () => { queryKey: unknown }) => {
      io.asked.push(options().queryKey)
      return {
        get data() {
          return io.files
        }
      }
    }
  }
}))
vi.mock("@/managers/ModalsManager", () => ({
  useModal: () => ({ openModal: (...args: unknown[]) => io.opened.push(args) })
}))
vi.mock("@gd/i18n", () => ({
  useTransContext: () => [
    (key: string, options?: { count?: number }) =>
      options?.count === undefined ? key : `${key}:${options.count}`
  ]
}))

const { default: KeptFiles } = await import("./KeptFiles")

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  document.body.textContent = ""
  io.asked = []
  io.opened = []
})
const mount = () => {
  const root = document.createElement("div")
  document.body.append(root)
  dispose = render(
    () => <KeptFiles instanceId={7} instanceName="Remarkably" />,
    root
  )
  return root
}

it("says nothing while no kept file waits", () => {
  io.files = []
  const root = mount()
  expect(io.asked).toEqual([["instance.getKeptPackFiles", 7]])
  expect(root.textContent).toBe("")
})

it("offers the kept files still waiting, and Review opens the list the notice opens", () => {
  io.files = ["config/a.toml", "config/b.json", "config/c.toml"]
  const root = mount()
  expect(root.textContent).toContain("notifications:_trn_pack_files_kept:3")
  const review = [...root.querySelectorAll("button")].find((button) =>
    button.textContent?.includes("notifications:_trn_pack_files_kept_review")
  )!
  review.click()
  expect(io.opened).toEqual([
    [{ name: "keptPackFiles" }, { id: 7, name: "Remarkably", files: io.files }]
  ])
})
