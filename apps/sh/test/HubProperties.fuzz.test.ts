import assert from "node:assert/strict"
import http from "node:http"
import type { AddressInfo } from "node:net"
import { Effect, Result, Schema } from "effect"
import { afterAll, beforeAll, it } from "vitest"
import { makeFetchHubClient } from "../src/client/HubClient.ts"
import { CiRun } from "../src/protocol/CiRun.ts"
import type { HubTransportError } from "../src/protocol/Errors.ts"
import type { Changeset, DriverLease, Sandbox, TerminalServerMessage, User } from "../src/protocol/Schemas.ts"
import { type AuthConfig, signUserToken } from "../worker/Auth.ts"
import {
  CODE_MODE_SDK_CATALOG,
  handleCodeModeMcp,
  type JsonRpcRequest,
  type SandboxTerminalBridge,
  searchCatalog,
} from "../worker/CodeModeMcp.ts"
import { emptyLease } from "../worker/DriverLease.ts"
import { HubCore, type HubStore, makeMemoryHubStore } from "../worker/HubCore.ts"
import { observedSiteBody } from "../worker/RequestTelemetry.ts"
import { repositoryAdmission } from "../worker/RepositoryAdmission.ts"
import { handleRequest } from "../worker/Router.ts"
import { SandboxSessionCoordinator } from "../worker/SandboxObject.ts"
import { handleSiteRequest, type SiteEnv } from "../worker/index.ts"

// Every property replays from one integer. A failure names the seed of the failing case.
const seed = Number(process.env.EFFECT_FUZZ_SEED ?? 20261219)
const runs = Number(process.env.EFFECT_FUZZ_EXECUTIONS ?? 100)
assert(Number.isSafeInteger(seed) && Number.isSafeInteger(runs) && runs > 0)

type Draw = (limit: number) => number
function property(name: string, check: (draw: Draw) => void | Promise<void>) {
  it(name, async () => {
    for (let i = 0; i < runs; i++) {
      let state = Math.imul(seed + i, 0x9e3779b1) >>> 0
      try {
        await check(limit => {
          state = (Math.imul(state, 1664525) + 1013904223) >>> 0
          return Math.floor(state / 2 ** 32 * limit)
        })
      } catch (cause) {
        throw new Error("Replay with EFFECT_FUZZ_SEED=" + (seed + i) + " EFFECT_FUZZ_EXECUTIONS=1", { cause })
      }
    }
  })
}

const list = <T>(length: number, f: (i: number) => T) => Array.from({ length }, (_, i) => f(i))
const pick = <T>(draw: Draw, items: ReadonlyArray<T>): T => items[draw(items.length)]!
const flip = (draw: Draw) => draw(2) === 1
const text = (draw: Draw, alphabet: ReadonlyArray<string>, min: number, max: number) =>
  list(min + draw(max - min + 1), () => pick(draw, alphabet)).join("")
const shuffle = <T>(draw: Draw, items: ReadonlyArray<T>): T[] => {
  const out = [...items]
  for (let i = out.length - 1; i > 0; i--) {
    const j = draw(i + 1)
    ;[out[i], out[j]] = [out[j]!, out[i]!]
  }
  return out
}
const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect)
const recase = (draw: Draw, value: string) => [...value].map(ch => flip(draw) ? ch.toUpperCase() : ch.toLowerCase()).join("")
const pad = (draw: Draw, value: string) => pick(draw, ["", " ", "  "]) + value + pick(draw, ["", " "])

const lower = [..."abcdefghijklmnopqrstuvwxyz0123456789-"]
const hexDigits = [..."0123456789abcdef"]
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const at = 1_800_000_000_000
const person = (login: string, role: User["role"] = "user"): User => ({ id: "gh:" + login, login, avatarUrl: "", role })
const [ada, ben, mia] = [person("ada"), person("ben"), person("mia", "maintainer")]
const people = [ada, ben, mia]

const scanOnly = (store: HubStore): HubStore => ({
  listSandboxes: store.listSandboxes, getSandbox: store.getSandbox, saveSandbox: store.saveSandbox,
  insertSandboxIfAbsent: store.insertSandboxIfAbsent, modifySandbox: store.modifySandbox,
  listChangesets: store.listChangesets, getChangeset: store.getChangeset, saveChangeset: store.saveChangeset,
  compareAndSwapChangeset: store.compareAndSwapChangeset, reconcileMerge: store.reconcileMerge,
  journal: store.journal, getUsage: store.getUsage, saveUsage: store.saveUsage,
})

// A population of stored sandboxes, each built as one of five shapes so that what should
// happen to it is known from how it was made rather than from the predicate under test.
type Shape = "scratch" | "fork" | "withdrawn" | "main" | "cloud"
interface Member { readonly sandbox: Sandbox; readonly shape: Shape; readonly owner: User }
const statuses = ["starting", "ready", "sleeping", "stopping", "stopped", "recovery-required"] as const
const admission = repositoryAdmission("acme/app,acme/lib")
const populate = async (draw: Draw, store: HubStore): Promise<Member[]> => {
  const size = draw(24)
  const ages = shuffle(draw, list(size, i => 1_000 + i))
  const members = list(size, (i): Member => {
    const shape = pick(draw, ["scratch", "fork", "withdrawn", "main", "cloud"] as const)
    const owner = pick(draw, people)
    const repo = shape === "scratch" ? null
      : { org: "acme", repo: shape === "withdrawn" ? "gone" : pick(draw, ["app", "lib"]), defaultBranch: "main" }
    return {
      shape, owner,
      sandbox: {
        id: (shape === "cloud" ? "cloud-" : shape === "main" ? "main-" : "sb-") + i,
        kind: repo === null ? "empty" : "repo", repo, branch: shape === "main" ? "main" : "branch-" + i, isMain: shape === "main",
        parentSandboxId: null, ownerId: owner.id, ownerLogin: owner.login, status: pick(draw, statuses),
        headCommit: null, commits: [], lease: emptyLease(), createdAt: at, updatedAt: ages[i] ?? 0,
      },
    }
  })
  for (const member of members) await run(store.saveSandbox(member.sandbox))
  return members
}

// 1
const branchAlphabet = [..."abzAZ09._/-"].concat([" ", "\t", "!", "?", "@", "#", "~", "é", "漢", "😀"])
const expectedBranch = (requested: string) => {
  let out = ""
  let gap = false
  for (let i = 0; i < requested.length; i++) {
    const unit = requested[i]!
    const safe = (unit >= "a" && unit <= "z") || (unit >= "A" && unit <= "Z") || (unit >= "0" && unit <= "9") || "._/-".includes(unit)
    if (!safe) gap = true
    else {
      out += (gap ? "-" : "") + unit
      gap = false
    }
  }
  if (gap) out += "-"
  let start = 0
  let end = out.length
  while (start < end && out[start] === "-") start++
  while (end > start && out[end - 1] === "-") end--
  return start === end ? "fork" : out.slice(start, end)
}
property("a fork's branch is the requested name with each run of unsafe characters made one dash and no dash at either end", async draw => {
  const hub = new HubCore({ store: makeMemoryHubStore() })
  const source = await run(hub.openSandbox(mia, { kind: "empty" }))
  for (let i = 0; i < 6; i++) {
    const requested = text(draw, branchAlphabet, 0, 16)
    const fork = await run(hub.forkSandbox(mia, { sourceSandboxId: source.id, branch: requested }))
    assert.equal(fork.branch, expectedBranch(requested), JSON.stringify(requested))
    assert.match(fork.branch, /^[a-zA-Z0-9._/-]+$/)
    assert(!fork.branch.startsWith("-") && !fork.branch.endsWith("-"), fork.branch)
  }
})

// 2
property("an owner is charged for the same sandboxes whether the store counts them or the hub scans for them", async draw => {
  const store = makeMemoryHubStore()
  const members = await populate(draw, store)
  // Half a second after the newest record was last touched, so no compute minute has accrued yet.
  const now = 1_500
  const usage = { forksToday: draw(6), computeMinutesToday: draw(200), dayKey: new Date(now).toISOString().slice(0, 10) }
  await run(store.saveUsage(ada.id, usage))
  for (const view of [store, scanOnly(store)]) {
    const hub = new HubCore({ store: view, admission, now: () => now })
    for (const who of people) {
      const charged = members.filter(({ sandbox, shape, owner }) => owner === who && shape !== "main" && shape !== "withdrawn" &&
        sandbox.status !== "stopped" && sandbox.status !== "recovery-required")
      assert.deepEqual(await run(hub.quotaOf(who)), {
        activeSandboxes: charged.length, maxSandboxes: 2,
        forksToday: who === ada ? usage.forksToday : 0, maxForksPerDay: 5,
        computeMinutesToday: who === ada ? usage.computeMinutesToday : 0, maxComputeMinutesPerDay: 120,
        unlimited: who === mia,
      })
    }
  }
})

// 3
property("a sandbox list holds exactly what its viewer may see, main first and then newest first, by either store path", async draw => {
  const store = makeMemoryHubStore()
  const members = await populate(draw, store)
  const kind = pick(draw, [undefined, "empty", "repo"] as const)
  const repository = pick(draw, [undefined, "app", "lib", "gone"] as const)
  const filter = {
    ...(kind === undefined ? {} : { kind }),
    ...(repository === undefined ? {} : { org: pad(draw, recase(draw, "acme")), repo: pad(draw, recase(draw, repository + pick(draw, ["", ".git"]))) }),
  }
  for (const who of people) {
    const expected = members.filter(({ sandbox, shape, owner }) => {
      if (sandbox.status === "stopped" || shape === "withdrawn") return false
      if (shape === "cloud" && owner !== who) return false
      // Without a storage authority only its owner may read a sandbox that needs recovery.
      if (sandbox.status === "recovery-required" && owner !== who) return false
      if (kind !== undefined && (kind === "empty") !== (shape === "scratch")) return false
      if (repository !== undefined) return sandbox.repo?.repo === repository
      return shape !== "scratch" || owner === who || who === mia
    }).sort((a, b) => Number(b.shape === "main") - Number(a.shape === "main") || b.sandbox.updatedAt - a.sandbox.updatedAt)
    for (const view of [store, scanOnly(store)]) {
      const hub = new HubCore({ store: view, admission, now: () => at })
      const listed = await run(hub.listSandboxes(who, filter))
      assert.deepEqual(listed.map(sandbox => sandbox.id), expected.map(member => member.sandbox.id), who.login + " " + JSON.stringify(filter))
    }
  }
})

// 4
const catalogFields = CODE_MODE_SDK_CATALOG.flatMap(entry => [entry.name, entry.category, entry.description, entry.signature])
const mentions = (field: string, needle: string) => {
  for (let offset = 0; offset + needle.length <= field.length; offset++) {
    let same = true
    for (let k = 0; same && k < needle.length; k++) same = field[offset + k]!.toLowerCase() === needle[k]
    if (same) return true
  }
  return false
}
const fragment = (draw: Draw) => {
  if (draw(4) === 0) return text(draw, [..."abcdefghijklmnopqrstuvwxyz "], 1, 4)
  const field = pick(draw, catalogFields)
  const start = draw(field.length)
  return field.slice(start, start + 1 + draw(12))
}
property("an SDK search finds exactly the methods that mention the query in any field, and a shorter query never finds fewer", draw => {
  const wanted = fragment(draw)
  const needle = wanted.trim().toLowerCase()
  const found = searchCatalog(pad(draw, recase(draw, wanted)))
  const expected = CODE_MODE_SDK_CATALOG.filter(entry =>
    [entry.name, entry.category, entry.description, entry.signature].some(field => mentions(field, needle)))
  assert.deepEqual(found.map(entry => entry.name), expected.map(entry => entry.name), JSON.stringify(wanted))
  if (needle.length > 1) {
    const wider = searchCatalog(flip(draw) ? needle.slice(1) : needle.slice(0, -1))
    for (const entry of found) assert(wider.includes(entry), entry.name)
  }
})

// 5
const offline = () => Effect.fail(new Error("These properties run no commands."))
const terminal: SandboxTerminalBridge = { exec: offline, screen: offline, send: offline }
const auth: AuthConfig = { sessionSecret: "hub-property-session-secret-0123456789", maintainerLogins: new Set(), allowDevLogin: false }
const routerHub = new HubCore({ store: makeMemoryHubStore() })
const route = (request: Request) => run(handleRequest(request, {
  hub: routerHub, auth, terminal, ws: { upgrade: () => Effect.succeed(new Response("Upgrade Required", { status: 426 })) },
}))
let bearer: Promise<string> | undefined
property("an unrecognised API route asks for sign-in first, then names only the method and path it was sent", async draw => {
  bearer ??= run(signUserToken(ada, auth.sessionSecret))
  const token = await bearer
  const method = pick(draw, ["GET", "POST", "PUT", "PATCH", "DELETE"])
  const path = "/api/" + pick(draw, ["x-", "unknown/", "sandboxes-", "v2/", "repos/"]) + text(draw, lower, 1, 12) +
    (flip(draw) ? "/" + text(draw, lower, 1, 6) : "")
  const query = pick(draw, ["", "?token=" + token, "?next=%2Fapp&n=" + draw(99)])
  const url = "https://sh.test" + path + query

  for (const headers of [{}, { cookie: "smithers_sh_session=not-a-token" }] as ReadonlyArray<Record<string, string>>) {
    const anonymous = await route(new Request(url, { method, headers }))
    assert.equal(anonymous.status, 401)
    assert.deepEqual(await anonymous.json(), { error: "UnauthorizedError", message: "Sign in with GitHub to use sandboxes." })
  }
  const missing = await route(new Request(url, { method, headers: { authorization: "Bearer " + token } }))
  assert.equal(missing.status, 404)
  assert.equal(missing.headers.get("cache-control"), "no-store")
  assert.deepEqual(await missing.json(), { error: "not_found", message: "Route not found: " + method + " " + path })
})

// 6 & 7
const shell = "<!doctype html><title>shell</title><div id=\"app\"></div>\n"
const site: SiteEnv = {
  ASSETS: {
    fetch: async request => new URL(request.url).pathname === "/index.html"
      ? new Response(shell, { headers: { "content-type": "text/html; charset=utf-8" } })
      : new Response("Not found", { status: 404 }),
  },
  SH_API: { fetch: async () => { throw new Error("A page request must never reach the API.") } },
}
const ownerName = (draw: Draw) => "o" + text(draw, lower, 0, 8)
const assetName = (draw: Draw) => text(draw, [..."abcdefghijklmnopqrstuvwxyz0123456789_-"], 1, 8) + "." + pick(draw, ["js", "css", "json", "png", "txt", "map", "wasm", "svg"])
const repositoryPath = (draw: Draw) => flip(draw)
  ? "/" + recase(draw, ownerName(draw)) + "/" + recase(draw, assetName(draw))
  : "/app/repos/" + pick(draw, ["api", "auth", "docs", "app", "changelogs"]) + "/" + assetName(draw)

property("a repository named like a file is a page exactly for a document or frame load, or for a client that accepts HTML", async draw => {
  const ranges = list(1 + draw(4), () => ({
    type: pick(draw, ["text/html", "application/xhtml+xml", "*/*", "text/*", "application/javascript", "image/avif"]),
    quality: pick(draw, [undefined, undefined, "0", "0.0", "0.5", "1", "0.001"]),
    charset: flip(draw),
  }))
  const accept = flip(draw) ? undefined : ranges.map(range =>
    recase(draw, range.type) + (range.charset ? ";" + pick(draw, ["", " "]) + "charset=utf-8" : "") +
    (range.quality === undefined ? "" : ";" + pick(draw, ["", " "]) + recase(draw, "q=") + range.quality)).join("," + pick(draw, ["", " "]))
  const destination = pick(draw, [undefined, undefined, undefined, "document", "iframe", "script", "style", "image", "empty"])
  const method = pick(draw, ["GET", "GET", "HEAD"])

  const only = ranges.length === 1 ? ranges[0] : undefined
  const bareWildcard = only !== undefined && only.type === "*/*" && only.quality === undefined && !only.charset
  const page = destination !== undefined ? destination === "document" || destination === "iframe"
    : accept === undefined || bareWildcard || ranges.some(range => range.type === "text/html" && (range.quality === undefined || Number(range.quality) > 0))

  const response = await handleSiteRequest(new Request("https://sh.test" + repositoryPath(draw), {
    method, headers: { ...(accept === undefined ? {} : { accept }), ...(destination === undefined ? {} : { "sec-fetch-dest": destination }) },
  }), site)
  const context = JSON.stringify({ accept, destination, method })
  assert.equal(response.status, page ? 200 : 404, context)
  assert.equal(await response.text(), method === "HEAD" ? "" : page ? shell : "Not found", context)
  assert.equal(response.headers.get("vary"), "Accept, Sec-Fetch-Dest", context)
  assert.equal(response.headers.get("cache-control"), "no-store", context)
  assert.match(response.headers.get("x-smithers-request-id") ?? "", uuid)
  assert.equal(response.headers.get("x-frame-options"), page ? "DENY" : null, context)
})

property("a path with no file behind it is the application shell, a plain 404 for a missing asset, or a repository page, by its shape alone", async draw => {
  const word = () => text(draw, lower, 1, 8)
  const cases: ReadonlyArray<readonly ["page" | "asset" | "repository", string]> = [
    ["page", "/" + ownerName(draw) + "/" + word()],
    ["page", "/" + ownerName(draw) + "/" + word() + "/sb-" + word()],
    ["page", "/" + ownerName(draw) + "/" + word() + "/" + word() + "/notes.md"],
    ["page", "/app/" + word()],
    ["asset", "/" + pick(draw, ["assets", "Assets", "ASSETS"]) + "/" + pick(draw, [word(), assetName(draw), word() + "/" + assetName(draw)])],
    ["asset", "/f-" + assetName(draw)],
    ["asset", "/" + ownerName(draw) + "/" + word() + "/" + assetName(draw)],
    ["asset", "/" + pick(draw, ["docs", "changelogs", "app"]) + "/" + assetName(draw)],
    ["asset", "/bad_" + word() + "/" + assetName(draw)],
    ["asset", "/app/repos/" + ownerName(draw) + "/" + assetName(draw)],
    ["asset", "/%zz/" + assetName(draw)],
    ["repository", repositoryPath(draw)],
  ]
  const [kind, path] = pick(draw, cases)
  const response = await handleSiteRequest(new Request("https://sh.test" + path), site)
  assert.equal(response.status, kind === "asset" ? 404 : 200, path)
  assert.equal(await response.text(), kind === "asset" ? "Not found" : shell, path)
  assert.equal(response.headers.get("cache-control"), kind === "page" ? "public, max-age=0, must-revalidate" : kind === "repository" ? "no-store" : null, path)
  assert.equal(response.headers.get("vary"), kind === "repository" ? "Accept, Sec-Fetch-Dest" : null, path)
  assert.equal(response.headers.get("content-security-policy"), kind === "asset" ? null : "frame-ancestors 'none'", path)
})

// 8
property("the site hands the API each request once, unchanged and stamped with one request ID, except a purchase while sales are closed", async draw => {
  const calls: Array<{ readonly url: string; readonly method: string; readonly id: string | null; readonly body: string }> = []
  const upstream = { status: pick(draw, [200, 201, 400, 404, 409, 500]), body: JSON.stringify({ echo: text(draw, lower, 0, 24) }) }
  const sales = pick(draw, [undefined, "enabled", "disabled", "Enabled"])
  const env: SiteEnv = {
    ...(sales === undefined ? {} : { SH_CLOUD_SALES: sales }),
    ASSETS: { fetch: async () => { throw new Error("An API request must never read a site asset.") } },
    SH_API: {
      fetch: async request => {
        calls.push({ url: request.url, method: request.method, id: request.headers.get("x-smithers-request-id"), body: await request.text() })
        return new Response(upstream.body, { status: upstream.status, headers: { "content-type": "application/json" } })
      },
    },
  }
  const method = pick(draw, ["GET", "POST", "PUT", "DELETE"])
  const path = pick(draw, ["/api/cloud", "/api/billing/checkout", "/api/cloud/gift", "/api/r" + text(draw, lower, 0, 10), "/auth/r" + text(draw, lower, 0, 10)])
  const url = "https://sh.test" + path + pick(draw, ["", "?a=1&b=%20two"])
  const body = method === "POST" || method === "PUT" ? text(draw, [..."abc {}\":,é\n"], 0, 40) : undefined
  const wellFormed = [8, 4, 4, 4, 12].map(n => text(draw, hexDigits, n, n))
  wellFormed[2] = pick(draw, [..."12345678"]) + wellFormed[2]!.slice(1)
  wellFormed[3] = pick(draw, [..."89ab"]) + wellFormed[3]!.slice(1)
  const supplied = pick(draw, [undefined, recase(draw, wellFormed.join("-")), "not-a-uuid", wellFormed.join("-").slice(1), "0" + wellFormed.join("-")])

  const response = await handleSiteRequest(new Request(url, {
    method, headers: supplied === undefined ? {} : { "x-smithers-request-id": supplied }, ...(body === undefined ? {} : { body }),
  }), env)
  const id = response.headers.get("x-smithers-request-id") ?? ""
  if (supplied !== undefined && uuid.test(supplied)) assert.equal(id, supplied)
  else {
    assert.match(id, uuid)
    assert.notEqual(id, supplied)
  }

  if (method === "POST" && sales !== "enabled" && (path === "/api/cloud" || path === "/api/billing/checkout")) {
    assert.equal(response.status, 403)
    assert.equal(response.headers.get("cache-control"), "no-store")
    assert.deepEqual(await response.json(), { code: "waitlist_only", waitlist: "https://ci.smithers.sh/invite" })
    assert.deepEqual(calls, [])
    return
  }
  assert.equal(response.status, upstream.status)
  assert.equal(await response.text(), upstream.body)
  assert.deepEqual(calls, [{ url, method, id, body: body ?? "" }])
})

// 9, 10 & 20
interface Tab {
  readonly id: string
  readonly who: User
  readonly frames: TerminalServerMessage[]
  readonly closes: Array<readonly [number | undefined, string | undefined]>
  readonly expected: string[]
  attached: boolean
}
const scratch: Sandbox = {
  id: "sb-shared", kind: "empty", repo: null, branch: "scratch", isMain: false, parentSandboxId: null,
  ownerId: ada.id, ownerLogin: ada.login, status: "ready", headCommit: null, commits: [], lease: emptyLease(), createdAt: at, updatedAt: at,
}
const session = (onLease?: (lease: DriverLease) => void) => {
  const state = { broadcasts: 0, writes: [] as string[] }
  const tabs: Tab[] = []
  const coordinator = new SandboxSessionCoordinator({
    write: data => { state.writes.push(data) },
    resize: () => {},
    replay: () => ({ data: "after-" + state.broadcasts, cols: 120, rows: 36 }),
  }, onLease)
  const open = (who: User) => {
    const tab: Tab = { id: "tab-" + tabs.length, who, frames: [], closes: [], expected: [], attached: true }
    tabs.push(tab)
    coordinator.attach(tab.id, {
      socket: {
        send: raw => { tab.frames.push(JSON.parse(raw) as TerminalServerMessage) },
        close: (code, reason) => { tab.closes.push([code, reason]) },
      },
      user: who, principal: { type: "human", id: who.id, label: who.login },
    }, scratch)
    return tab
  }
  const close = (tab: Tab) => {
    tab.attached = false
    coordinator.detach(tab.id)
  }
  const live = () => tabs.filter(tab => tab.attached)
  return { coordinator, state, tabs, open, close, live }
}
const outputs = (tab: Tab) => tab.frames.flatMap(frame => frame.type === "output" ? [frame.data] : [])
const lastLease = (tab: Tab) => tab.frames.filter(frame => frame.type === "lease").at(-1)

property("every attached tab receives one replay and then exactly the output broadcast while it was attached, in order", draw => {
  const { coordinator, state, tabs, open, close, live } = session()
  const replays = new Map<string, string>()
  for (let step = 0; step < 30; step++) {
    const action = draw(4)
    if (action < 2 && tabs.length < 12) {
      const tab = open(pick(draw, people))
      replays.set(tab.id, "after-" + state.broadcasts)
    } else if (action === 2 && live().length > 0) close(pick(draw, live()))
    else {
      const chunk = "chunk-" + state.broadcasts++ + "\n"
      for (const tab of live()) tab.expected.push(chunk)
      coordinator.broadcastOutput(chunk)
    }
  }
  for (const tab of tabs) {
    assert.deepEqual(outputs(tab), tab.expected, tab.id)
    assert.deepEqual(tab.frames.filter(frame => frame.type === "replay"), [{ type: "replay", data: replays.get(tab.id), cols: 120, rows: 36 }])
    assert.equal(tab.frames[0]?.type, "replay")
    assert.deepEqual(tab.closes, [])
  }
  assert.equal(coordinator.clientCount, live().length)
})

property("stopping a session closes every attached tab once after a final empty lease, and nothing typed or attached later has any effect", draw => {
  const leases: DriverLease[] = []
  const { coordinator, state, tabs, open, close, live } = session(lease => { leases.push(lease) })
  let stopped = false
  const act = (step: number) => {
    const action = draw(5)
    if (action === 0 && tabs.length < 8 && !stopped) {
      open(pick(draw, people))
      return
    }
    const tab = pick(draw, tabs)
    if (action === 1 && tab.attached) close(tab)
    else if (action === 2) coordinator.handleClientMessage(tab.id, { type: "claim_driver" })
    else if (action === 3) coordinator.handleClientMessage(tab.id, { type: "resize", cols: 80 + step, rows: 24 })
    else coordinator.handleClientMessage(tab.id, { type: "input", data: "key-" + step })
  }
  open(ada)
  const before = 10 + draw(10)
  for (let step = 0; step < before; step++) act(step)

  const reason = pick(draw, ["Sandbox stopping", "Maintenance window"])
  const present = live()
  const typed = state.writes.length
  coordinator.stop(reason)
  stopped = true
  const counts = tabs.map(tab => tab.frames.length)
  for (const tab of present) tab.attached = false
  const late = list(1 + draw(3), () => open(pick(draw, people)))
  for (const tab of late) tab.attached = false
  for (let step = 0; step < 12; step++) act(100 + step)
  coordinator.broadcastOutput("late output\n")

  for (const tab of present) {
    assert.deepEqual(tab.closes, [[1000, reason]], tab.id)
    assert.deepEqual(tab.frames.at(-1), { type: "lease", lease: emptyLease(), youAreDriver: false, canDrive: tab.who !== ben })
  }
  for (const tab of late) assert.deepEqual([tab.closes, tab.frames], [[[1000, "Sandbox stopping"]], []], tab.id)
  for (const tab of tabs) {
    if (!present.includes(tab) && !late.includes(tab)) assert.deepEqual(tab.closes, [], tab.id)
  }
  assert.deepEqual(tabs.slice(0, counts.length).map(tab => tab.frames.length), counts)
  assert.equal(state.writes.length, typed)
  assert.deepEqual([coordinator.lease, coordinator.clientCount, leases.at(-1)], [emptyLease(), 0, emptyLease()])
})

// 11
const known = ["initialize", "ping", "notifications/initialized", "tools/list"] as const
const rpcHub = new HubCore({ store: makeMemoryHubStore() })
const rpc = (request: JsonRpcRequest) => run(handleCodeModeMcp(rpcHub, terminal, ada, request))
property("a JSON-RPC answer echoes its request's ID, null when there was none, and reports any unknown method by name", async draw => {
  const id = pick(draw, [undefined, null, 0, -1, draw(1_000_000), draw(100) / 8, "", text(draw, [..."abc-_.:/ é"], 1, 12)])
  const unknown = pick(draw, ["x/", "tools/x", "resources/", "Initialize", "PING", "tools/list "]) + text(draw, lower, 0, 8)
  const method = flip(draw) ? pick(draw, known) : unknown
  const answer = await rpc({ jsonrpc: "2.0", method, ...(id === undefined ? {} : { id }) })

  assert.equal(answer.jsonrpc, "2.0")
  assert.equal(answer.id, id ?? null)
  if (!(known as ReadonlyArray<string>).includes(method) && method !== "tools/call") {
    assert.deepEqual(answer, { jsonrpc: "2.0", id: id ?? null, error: { code: -32601, message: "Method not found: " + method } })
    return
  }
  assert.equal(answer.error, undefined)
  if (method === "tools/list") {
    const tools = (answer.result as { readonly tools: ReadonlyArray<{ readonly name: string }> }).tools
    assert.deepEqual(tools.map(tool => tool.name), ["smithers_search", "smithers_execute"])
  } else if (method !== "initialize") assert.deepEqual(answer.result, {})
})

// 12
property("a sandbox's history is its commits in first-seen order with the latest receipt as head, and a fork starts from a copy", async draw => {
  let clock = at
  const hub = new HubCore({ store: makeMemoryHubStore(), now: () => ++clock })
  const first = await run(hub.openSandbox(mia, { kind: "empty" }))
  const model = new Map<string, { readonly branch: string; readonly shas: string[]; head: string | null }>([[first.id, { branch: "scratch", shas: [], head: null }]])
  const shas = list(6, i => String(i).repeat(40))
  for (let step = 0; step < 20; step++) {
    const id = pick(draw, [...model.keys()])
    const entry = model.get(id)
    assert(entry)
    if (draw(4) === 0) {
      const fork = await run(hub.forkSandbox(mia, { sourceSandboxId: id, branch: "b" + step }))
      model.set(fork.id, { branch: "b" + step, shas: [...entry.shas], head: entry.head })
    } else {
      const sha = pick(draw, shas)
      const named = flip(draw)
      const { commit } = await run(hub.recordCommit(mia, id, { sha, message: "m" + step, author: named ? "pair" : "", branch: named ? "elsewhere" : "" }))
      assert.deepEqual(commit, { sha, message: "m" + step, author: named ? "pair" : "mia", branch: named ? "elsewhere" : entry.branch, timestamp: clock })
      if (!entry.shas.includes(sha)) entry.shas.push(sha)
      entry.head = sha
    }
  }
  for (const [id, entry] of model) {
    const stored = await run(hub.getSandbox(id))
    assert.deepEqual([stored.commits.map(commit => commit.sha), stored.headCommit?.sha ?? null], [entry.shas, entry.head], id)
  }
})

// 13
property("the journal behaves as a map whose conditional write succeeds exactly when the key holds the expected value", async draw => {
  const { journal } = makeMemoryHubStore()
  const model = new Map<string, string>()
  const values = ["", "a", "b", "{\"n\":1}"]
  for (let step = 0; step < 40; step++) {
    const key = pick(draw, ["k1", "k2", "sandbox-stop/receipt/op"])
    const value = pick(draw, values)
    const action = draw(3)
    if (action === 0) assert.equal(await run(journal.get(key)), model.get(key) ?? null)
    else if (action === 1) {
      await run(journal.put(key, value))
      model.set(key, value)
    } else {
      const expected = pick(draw, [null, ...values])
      const held = model.has(key) ? model.get(key) : null
      assert.equal(await run(journal.compareAndSwap(key, expected, value)), held === expected, JSON.stringify({ key, expected, held }))
      if (held === expected) model.set(key, value)
    }
  }
  for (const key of ["k1", "k2", "sandbox-stop/receipt/op"]) assert.equal(await run(journal.get(key)), model.get(key) ?? null)
})

// 14
const spellings = [
  { org: "acme", repo: "app", slug: "acme/app" }, { org: "ACME", repo: "App", slug: "acme/app" }, { org: " acme ", repo: "app.git", slug: "acme/app" },
  { org: "acme", repo: "lib", slug: "acme/lib" }, { org: "Acme", repo: " LIB.git ", slug: "acme/lib" },
] as const
property("changesets list in stack order, oldest first within a level and by arrival within a tie, for one repository at a time", async draw => {
  const store = makeMemoryHubStore()
  const arrived: Array<{ row: Changeset; slug: string }> = []
  for (let step = 0; step < 4 + draw(16); step++) {
    const spelled = pick(draw, spellings)
    const id = "cs-" + draw(10)
    const previous = arrived.find(entry => entry.row.id === id)
    const row: Changeset = {
      id, repo: { org: spelled.org, repo: spelled.repo, defaultBranch: "main" }, sandboxId: "sb-" + step, branch: "b" + step, baseBranch: "main",
      parentChangesetId: null, title: "t" + step, status: "open", commits: [], authorId: ada.id, authorLogin: ada.login,
      stackIndex: draw(4), createdAt: draw(5), mergedAt: null,
    }
    await run(store.saveChangeset(row))
    // Saving an ID again replaces the row where it stands.
    if (previous) Object.assign(previous, { row, slug: spelled.slug })
    else arrived.push({ row, slug: spelled.slug })
  }
  const ordered = (slug?: string) => arrived
    .map((entry, arrival) => ({ ...entry, arrival }))
    .filter(entry => slug === undefined || entry.slug === slug)
    .sort((a, b) => a.row.stackIndex - b.row.stackIndex || a.row.createdAt - b.row.createdAt || a.arrival - b.arrival)
    .map(entry => entry.row)
  for (const slug of ["acme/app", "acme/lib", "acme/none"]) {
    assert.deepEqual(await run(store.listChangesets(recase(draw, slug))), ordered(slug), slug)
  }
  assert.deepEqual(await run(store.listChangesets()), ordered())
})

// 15
// A real loopback server that answers whatever the property planned and records what it was sent.
interface Received { readonly method: string; readonly url: string; readonly authorization: string | undefined; readonly contentType: string | undefined; readonly body: string }
let server: http.Server
let origin = ""
let planned = { status: 200, body: "{}" }
const received: Received[] = []
beforeAll(async () => {
  server = http.createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on("data", (chunk: Buffer) => { chunks.push(chunk) })
    request.on("end", () => {
      received.push({
        method: request.method ?? "", url: request.url ?? "", authorization: request.headers.authorization,
        contentType: request.headers["content-type"], body: Buffer.concat(chunks).toString("utf8"),
      })
      response.writeHead(planned.status, { "content-type": "application/json" }).end(planned.body)
    })
  })
  await new Promise<void>(resolve => { server.listen(0, "127.0.0.1", resolve) })
  origin = "http://127.0.0.1:" + (server.address() as AddressInfo).port
})
afterAll(async () => {
  server.closeAllConnections()
  await new Promise<void>(resolve => { server.close(() => resolve()) })
})

const awkward = [..."abc019-_"].concat(["/", " ", "?", "#", "%", "é", "+"])
const nothing: Record<string, unknown> = {}
// One client call and the request it must make; every call fails the same way.
interface Operation {
  readonly call: Effect.Effect<unknown, HubTransportError>
  readonly method: string
  readonly path: string
  readonly query: ReadonlyArray<readonly [string, string]>
  readonly body: unknown
}
property("the hub client sends each call to its documented route and turns any answer into its payload or one typed failure", async draw => {
  const token = flip(draw) ? "token-" + draw(1_000_000) : undefined
  const client = makeFetchHubClient({ baseUrl: origin + pick(draw, ["", "/"]), ...(token === undefined ? {} : { token }) })
  const id = text(draw, awkward, 1, 10)
  const branch = pick(draw, [undefined, "", "topic", "feature/x y"])
  const timeoutMs = pick(draw, [undefined, 0, 1500])
  const command = text(draw, awkward, 0, 12)
  const filter = { ...(flip(draw) ? { org: "Acme Co" } : {}), ...(flip(draw) ? { repo: "app&lib" } : {}), ...(flip(draw) ? { kind: "repo" as const } : {}) }
  const operations: ReadonlyArray<Operation> = [
    { call: client.listSandboxes(filter), method: "GET", path: "/api/sandboxes", query: Object.entries(filter), body: undefined },
    { call: client.openSandbox({ kind: "empty" }), method: "POST", path: "/api/sandboxes/open", query: [], body: { kind: "empty" } },
    { call: client.forkSandbox(branch === undefined ? { sourceSandboxId: id } : { sourceSandboxId: id, branch }), method: "POST",
      path: "/api/sandboxes/" + encodeURIComponent(id) + "/fork", query: [], body: branch ? { branch } : {} },
    { call: client.execSandbox(id, command, timeoutMs), method: "POST", path: "/api/sandboxes/" + encodeURIComponent(id) + "/exec", query: [],
      body: timeoutMs === undefined ? { command } : { command, timeoutMs } },
    { call: client.stopSandbox(id), method: "POST", path: "/api/sandboxes/" + encodeURIComponent(id) + "/stop", query: [], body: undefined },
  ]
  const operation = pick(draw, operations)

  const status = pick(draw, [200, 201, 400, 401, 403, 404, 409, 429, 500, 503])
  const payload: Record<string, unknown> = {
    ...(flip(draw) ? { code: pick(draw, ["sandbox_read_only", 7]) } : {}),
    ...(flip(draw) ? { message: pick(draw, ["Read-only.", 404, ""]) } : {}),
    n: draw(99),
  }
  // Half the answers are a JSON object; the rest are JSON of another shape, not JSON, or nothing.
  const answer = pick(draw, [
    { body: JSON.stringify(payload), data: payload }, { body: JSON.stringify(payload), data: payload }, { body: JSON.stringify(payload), data: payload },
    { body: "[1,2]", data: nothing }, { body: "\"text\"", data: nothing }, { body: "<html>busy</html>", data: nothing },
    { body: "", data: nothing }, { body: "null", data: nothing },
  ])
  planned = { status, body: answer.body }
  received.length = 0
  const result = await Effect.runPromise(Effect.result(operation.call))

  assert.equal(received.length, 1)
  const sent = received[0]!
  const target = new URL(sent.url, origin)
  assert.deepEqual([sent.method, target.pathname, [...target.searchParams.entries()]], [operation.method, operation.path, operation.query])
  assert.equal(sent.url.startsWith(operation.path), true, sent.url)
  assert.equal(sent.authorization, token === undefined ? undefined : "Bearer " + token)
  assert.equal(sent.contentType, operation.body === undefined ? undefined : "application/json")
  assert.deepEqual(sent.body === "" ? undefined : JSON.parse(sent.body), operation.body)

  if (!Result.isFailure(result)) {
    assert(status < 300, "A failing status must not resolve")
    assert.deepEqual(result.success, answer.data)
    return
  }
  assert(status >= 300, "A successful status must not fail: " + result.failure.message)
  const [code, message] = [answer.data["code"], answer.data["message"]]
  assert.deepEqual(
    { tag: result.failure._tag, status: result.failure.status, code: result.failure.code, message: result.failure.message },
    { tag: "HubTransportError", status, code: typeof code === "string" ? code : undefined, message: typeof message === "string" ? message : "HTTP " + status },
  )
})

// 16
property("a response body observed for telemetry reaches the reader byte for byte and then ends", async draw => {
  const chunks = list(draw(9), () => Uint8Array.from(list(1 + draw(64), () => draw(256))))
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk)
      controller.close()
    },
  })
  const request = new Request("https://sh.test/api/sandboxes")
  const observed = observedSiteBody(new Response(source), request, "0d9c4f3e-7a61-4c2b-9f10-5e6d7c8b9a01", Date.now())
  assert(observed !== null)
  const reader = observed.getReader()
  const read: number[] = []
  for (let next = await reader.read(); !next.done; next = await reader.read()) read.push(...next.value)
  assert.deepEqual(read, chunks.flatMap(chunk => [...chunk]))
  assert.deepEqual(await reader.read(), { done: true, value: undefined })
})

// 17
const labels = (draw: Draw) => "//" + text(draw, [..."abc/"], 0, 6) + ":" + text(draw, [..."xyz_"], 1, 5)
property("a CI run decodes to exactly what was sent when every field is well formed, and not at all when any one field is wrong", draw => {
  const milliseconds = () => pick(draw, [0, 0.5, draw(10_000), 86_400_000])
  const result = () => ({
    label: labels(draw), status: pick(draw, ["waiting", "running", "ran", "hit", "failed", "skipped"]),
    ...(flip(draw) ? { needs: list(draw(3), () => labels(draw)) } : {}),
    ...(flip(draw) ? { durationMs: milliseconds() } : {}),
    ...(flip(draw) ? { reason: pick(draw, ["Cancelled", "Upstream check failed"]) } : {}),
    ...(flip(draw) ? { savedMs: milliseconds() } : {}),
  })
  const valid = {
    id: text(draw, hexDigits, 1, 12), title: text(draw, [..."abc xyz"], 0, 12), status: pick(draw, ["running", "passed", "failed", "interrupted"]),
    durationMs: milliseconds(), ...(flip(draw) ? { revision: draw(50) } : {}), results: list(1 + draw(4), result),
  }
  const decode = Schema.decodeUnknownSync(CiRun)
  assert.deepEqual(decode(valid), valid)

  const firstResult = valid.results[0]
  const broken: ReadonlyArray<unknown> = [
    { ...valid, id: 7 }, { ...valid, title: null }, { ...valid, status: "done" }, { ...valid, results: "none" },
    ...[-1, Number.NaN, Number.POSITIVE_INFINITY, "5", null].map(durationMs => ({ ...valid, durationMs })),
    ...[
      { status: "queued" }, { label: 5 }, { durationMs: -0.5 }, { savedMs: Number.NEGATIVE_INFINITY }, { needs: [1] }, { needs: "//a:b" }, { reason: 3 },
    ].map(change => ({ ...valid, results: [{ ...firstResult, ...change }, ...valid.results.slice(1)] })),
  ]
  const wrong = pick(draw, broken)
  let refused = false
  try {
    decode(wrong)
  } catch {
    refused = true
  }
  assert(refused, "Decoded a malformed run: " + JSON.stringify(wrong))
})

// 18
property("opening returns one scratch sandbox per person, one main per repository and one sandbox per branch, however the request is spelled", async draw => {
  const store = makeMemoryHubStore()
  const hub = new HubCore({ store, admission, limits: { maxSandboxes: 1_000_000, maxForksPerDay: 1_000_000, maxComputeMinutesPerDay: 1_000_000 } })
  const opened = new Map<string, string>()
  for (let step = 0; step < 16; step++) {
    const who = pick(draw, people)
    if (draw(3) === 0) {
      const sandbox = await run(hub.openSandbox(who, { kind: "empty" }))
      const key = "scratch of " + who.login
      assert.equal(sandbox.id, opened.get(key) ?? sandbox.id)
      assert(opened.has(key) || ![...opened.values()].includes(sandbox.id))
      assert.deepEqual([sandbox.kind, sandbox.repo, sandbox.ownerId, sandbox.isMain], ["empty", null, who.id, false])
      opened.set(key, sandbox.id)
      continue
    }
    const repo = pick(draw, ["app", "lib"])
    const branch = pick(draw, [undefined, "main", "topic", "Topic", "release/1"])
    const sandbox = await run(hub.openSandbox(who, {
      kind: "repo", org: pad(draw, recase(draw, "acme")), repo: pad(draw, recase(draw, repo + pick(draw, ["", ".git"]))),
      ...(branch === undefined ? {} : { branch: pad(draw, branch) }),
    }))
    const main = branch === undefined || branch === "main"
    const key = repo + " at " + (main ? "main" : branch)
    assert.equal(sandbox.id, opened.get(key) ?? sandbox.id, key)
    assert(opened.has(key) || ![...opened.values()].includes(sandbox.id), key)
    if (main) assert.equal(sandbox.id, "main-acme-" + repo)
    assert.deepEqual([sandbox.kind, sandbox.repo, sandbox.isMain, sandbox.branch],
      ["repo", { org: "acme", repo, defaultBranch: "main" }, main, main ? "main" : branch])
    opened.set(key, sandbox.id)
  }
  assert.deepEqual((await run(store.listSandboxes())).map(sandbox => sandbox.id).sort(), [...opened.values()].sort())
})

// 19
property("the search tool prints each matching method as its category, description and signature, and nothing else", async draw => {
  const query = pick(draw, [undefined, pad(draw, recase(draw, fragment(draw))), "no such method " + draw(9)])
  const answer = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "smithers_search", arguments: query === undefined ? {} : { query } } })
  const printed = (answer.result as { readonly content: ReadonlyArray<{ readonly type: string; readonly text: string }> }).content
  assert.deepEqual(printed.map(part => part.type), ["text"])
  const matches = searchCatalog(query)
  const body = printed[0]?.text ?? ""
  if (matches.length === 0) {
    assert.equal(body, "No matching SDK methods.")
    return
  }
  const blocks = body.split("\n\n").map(block => block.split("\n"))
  assert.deepEqual(blocks.map(lines => lines.length), matches.map(() => 2))
  assert.deepEqual(
    blocks.map(([comment, signature]) => CODE_MODE_SDK_CATALOG.filter(entry => entry.signature === signature && comment === "// [" + entry.category + "] " + entry.description).map(entry => entry.name)),
    matches.map(entry => [entry.name]),
  )
})

// 20
property("the lease the hub is told to record and the lease every tab last saw are the coordinator's own, after any action", draw => {
  const leases: DriverLease[] = []
  const { coordinator, tabs, open, close, live } = session(lease => { leases.push(lease) })
  assert.deepEqual(coordinator.lease, emptyLease())
  for (let step = 0; step < 40; step++) {
    const action = draw(6)
    if (action === 0 && tabs.length < 10) open(pick(draw, people))
    else if (live().length > 0) {
      const tab = pick(draw, live())
      if (action === 1) close(tab)
      else if (action === 2 || action === 3) coordinator.handleClientMessage(tab.id, { type: "claim_driver" })
      else if (action === 4) coordinator.handleClientMessage(tab.id, { type: "release_driver" })
      else coordinator.handleClientMessage(tab.id, { type: "input", data: "x" })
    }
    const lease = coordinator.lease
    if (leases.length > 0) assert.deepEqual(leases.at(-1), lease)
    const seated = live().filter(tab => tab.who.id === lease.driver?.id)
    if (lease.driver !== null) assert(seated.length > 0 && seated.every(tab => tab.who !== ben), "The driver must be attached and allowed to drive")
    for (const tab of live()) {
      assert.deepEqual(lastLease(tab), { type: "lease", lease, youAreDriver: tab.who.id === lease.driver?.id, canDrive: tab.who !== ben }, tab.id)
    }
    assert.equal(coordinator.clientCount, live().length)
  }
})
