import { afterEach, expect, it, vi } from "vitest"
import { render } from "solid-js/web"

const io = vi.hoisted(() => ({
  files: undefined as string[] | undefined,
  version: "1.15.9" as string | undefined,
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
    (key: string, options?: { count?: number; version?: string }) =>
      [key, options?.version, options?.count]
        .filter((part) => part !== undefined)
        .join(":")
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
    () => (
      <KeptFiles
        instanceId={7}
        instanceName="Remarkably"
        version={io.version}
      />
    ),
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
  expect(root.textContent).toContain(
    "notifications:_trn_pack_files_kept_in_version:1.15.9:3"
  )
  const review = [...root.querySelectorAll("button")].find((button) =>
    button.textContent?.includes("notifications:_trn_pack_files_kept_review")
  )!
  review.click()
  expect(io.opened).toEqual([
    [{ name: "keptPackFiles" }, { id: 7, name: "Remarkably", files: io.files }]
  ])
})

it("says the update has the files when the version name is not known", () => {
  io.files = ["config/a.toml"]
  io.version = undefined
  const root = mount()
  expect(root.textContent).toContain("notifications:_trn_pack_files_kept:1")
  io.version = "1.15.9"
})
