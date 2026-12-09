import { afterEach, expect, test, vi } from "vitest"
import { render } from "solid-js/web"
import { createStore } from "solid-js/store"

const control = vi.hoisted(() => ({
  lists: null as any,
  mutation: vi.fn(),
  refetch: vi.fn()
}))
vi.mock("@gd/ui", () => import("@/test/uiBasic.fixture"))
vi.mock("@gd/i18n", () => ({
  Trans: (props: any) => <span>{props.key}</span>,
  useTransContext: () => [(key: string) => key]
}))
vi.mock("@solidjs/router", () => ({ useParams: () => ({ id: "7" }) }))
vi.mock("@/utils/rspcClient", () => ({
  rspc: {
    createQuery: (opts: any) => ({
      get data() {
        return control.lists[opts().queryKey[0]]
      },
      refetch: control.refetch
    }),
    createMutation: (opts: any) => ({
      mutateAsync: (payload: any) =>
        control.mutation(opts().mutationKey[0], payload),
      isPending: false
    })
  }
}))
import PlayersTab from "./PlayersTab"
let dispose: () => void
let root: HTMLDivElement
afterEach(() => {
  dispose?.()
  root?.remove()
  vi.clearAllMocks()
})
function mount(ips: any[], more: Record<string, unknown> = {}) {
  const [lists] = createStore({
    "server.getWhitelist": [{ name: "SyntheticPlayer", uuid: "player-id" }],
    "server.getOps": [],
    "server.getBannedPlayers": [],
    "server.getBannedIps": ips,
    ...more
  })
  control.lists = lists
  control.mutation.mockResolvedValue(undefined)
  root = document.createElement("div")
  document.body.append(root)
  dispose = render(() => <PlayersTab />, root)
}
function bannedTab() {
  const tab = [...root.querySelectorAll("button")].find((button) =>
    button.textContent?.includes("_trn_server_players_banned_ips")
  )!
  tab.click()
}
test("visible banned-IP rows emit no remote resource while retaining local address, reason and exact unban payload", async () => {
  mount([
    { ip: "192.0.2.42", reason: "Synthetic reason" },
    { ip: "2001:db8::42", reason: "IPv6 reason" }
  ])
  expect(root.querySelector("img")?.getAttribute("src")).toBe(
    "https://mc-heads.net/avatar/SyntheticPlayer/24"
  )
  bannedTab()
  expect(root.textContent).toContain("192.0.2.42")
  expect(root.textContent).toContain("2001:db8::42")
  expect(root.textContent).toContain("Synthetic reason")
  expect(root.querySelectorAll("img, [src], [href]")).toHaveLength(0)
  const remove = [...root.querySelectorAll("button")].find((button) =>
    button.textContent?.includes("_trn_server_players_unban")
  )!
  remove.click()
  await Promise.resolve()
  expect(control.mutation).toHaveBeenCalledWith("server.unbanIp", {
    serverId: 7,
    ip: "192.0.2.42"
  })
  expect(control.refetch).toHaveBeenCalledOnce()
})
test("empty banned-IP list mounts no resource or unban row", () => {
  mount([])
  bannedTab()
  expect(root.querySelectorAll("img, [src], [href]")).toHaveLength(0)
  expect(root.textContent).toContain("_trn_server_players_no_entries")
})

function operatorsTab() {
  const tab = [...root.querySelectorAll("button")].find((button) =>
    button.textContent?.includes("_trn_server_players_operators")
  )!
  tab.click()
}
const SERVER_DEFAULT = "_trn_server_players_op_level_server_default"
const WHY = "_trn_server_players_op_level_running"

test("a running server offers no operator level, and says why", () => {
  mount([], { "server.getServerDetails": { state: { status: "running" } } })
  operatorsTab()

  expect(root.textContent).toContain(SERVER_DEFAULT)
  expect(root.textContent).toContain(WHY)
})

test("a stopped server offers the operator levels", () => {
  mount([], { "server.getServerDetails": { state: { status: "stopped" } } })
  operatorsTab()

  expect(root.textContent).not.toContain(SERVER_DEFAULT)
  expect(root.textContent).not.toContain(WHY)
})

test("an operator of a running server is listed at the level the server saved", () => {
  mount([], {
    "server.getServerDetails": { state: { status: "running" } },
    "server.getOps": [{ name: "Notch", uuid: "notch-id", level: 4 }]
  })
  operatorsTab()

  expect(root.textContent).toContain("_trn_server_players_op_level_4")
})

const whitelistSwitch = () =>
  root.querySelector<HTMLInputElement>('input[type="checkbox"]')!

test("a new server shows that its whitelist does not count", () => {
  mount([], { "server.getServerProperties": { motd: "A Minecraft Server" } })

  expect(root.textContent).toContain("_trn_server_players_whitelist_only")
  expect(whitelistSwitch().checked).toBe(false)
})

test("a server that lets in only listed players shows it", () => {
  mount([], { "server.getServerProperties": { "white-list": "true" } })

  expect(whitelistSwitch().checked).toBe(true)
})

test("the switch makes the whitelist count and reads the setting again", async () => {
  mount([], { "server.getServerProperties": { "white-list": "false" } })

  whitelistSwitch().click()
  await Promise.resolve()
  await Promise.resolve()

  expect(control.mutation).toHaveBeenCalledWith("server.setWhitelistEnabled", {
    serverId: 7,
    enabled: true
  })
  expect(control.refetch).toHaveBeenCalledOnce()
})

test("a second press on Remove just after a player went does not remove the player that moved up", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
  try {
    const [lists, setLists] = createStore({
      "server.getWhitelist": [
        { name: "Alex", uuid: "alex-id" },
        { name: "Steve", uuid: "steve-id" }
      ],
      "server.getOps": [],
      "server.getBannedPlayers": [],
      "server.getBannedIps": []
    })
    control.lists = lists
    control.mutation.mockImplementation(async (_key: string, payload: any) => {
      setLists("server.getWhitelist", (players) =>
        players.filter((player) => player.uuid !== payload.uuid)
      )
    })
    root = document.createElement("div")
    document.body.append(root)
    dispose = render(() => <PlayersTab />, root)
    const remove = () =>
      [...root.querySelectorAll("button")].find((button) =>
        button.textContent?.includes("_trn_server_players_remove")
      )!
    const flush = async () => {
      for (let i = 0; i < 5; i++) await Promise.resolve()
    }

    remove().click()
    await flush()
    expect(root.textContent).not.toContain("Alex")
    expect(remove().disabled).toBe(true)
    remove().click()
    await flush()
    expect(control.mutation).toHaveBeenCalledOnce()

    vi.advanceTimersByTime(1000)
    await flush()
    remove().click()
    await flush()
    expect(control.mutation).toHaveBeenLastCalledWith(
      "server.removeFromWhitelist",
      { serverId: 7, uuid: "steve-id" }
    )
  } finally {
    vi.useRealTimers()
  }
})
