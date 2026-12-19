import { createHash } from "node:crypto"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import http from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import type { Sandbox, User } from "../src/protocol/Schemas.ts"
import { startLocalServer } from "../src/server/LocalServer.ts"
import { signUserToken } from "../worker/Auth.ts"
import { deriveCitcHubSecret } from "../worker/CitcBridge.ts"
import * as PublicSource from "../worker/PublicSource.ts"
import { verifyAuthToken } from "../worker/citc/Auth.ts"
import { SW_KILL_SWITCH_JS } from "../worker/index.ts"

// One real local hub behind the production site worker: built pages read from a temporary
// directory, the production router, the storage hub and SQLite on disk, and /bin/sh behind
// each sandbox. Every request is raw HTTP, so a journey controls the exact path and headers
// a browser, a CLI or an attacker would send. Public source is never read: the reader the
// hub is given refuses every call.

interface Person { readonly user: User; readonly token: string }
interface Answer {
  readonly status: number
  readonly headers: http.IncomingHttpHeaders
  readonly body: Buffer
  readonly text: string
  readonly json: Record<string, unknown>
}
interface Quota { readonly activeSandboxes: number; readonly forksToday: number; readonly unlimited: boolean }

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const sessionSecret = "site-journey-signing-secret-" + process.pid
const shell = "<!doctype html><title>Smithers</title><div id=\"app\">application shell fixture</div>\n"
const pages = {
  "pricing.html": "<!doctype html><title>Pricing</title><h1>pricing fixture</h1>\n",
  "open-source.html": "<!doctype html><title>Open source</title><h1>open source fixture</h1>\n",
  "agents.html": "<!doctype html><title>Agents</title><h1>agents fixture</h1>\n",
} as const
const script = "export const marker = \"asset-fixture\"\n"
const binary = Buffer.from([0, 255, 1, 254, 0, 128, 10, 13])
const secret = "outside the static root " + process.pid

let hub: Awaited<ReturnType<typeof startLocalServer>>
let root: string
let port: number
let serial = 0
let provisioner: Person
let mainId: string
const savedEnv: Record<string, string | undefined> = {}

const unavailable = () => Effect.fail(new PublicSource.PublicSourceError({ code: "offline", message: "Journeys never read public source.", retryable: false }))
const offlineSource: PublicSource.PublicSource = { resolve: unavailable, enumerate: unavailable, readBlob: unavailable }

const signIn = async (login: string, role: User["role"]): Promise<Person> => {
  const user: User = { id: "gh:" + login, login, avatarUrl: "", role }
  return { user, token: await Effect.runPromise(signUserToken(user, hub.auth.sessionSecret)) }
}
const person = (role: User["role"] = "user") => signIn(role + "-" + ++serial, role)
// What that person's own browser tab sends, as opposed to a bearer token.
const browser = (who: Person) => ({ cookie: "smithers_sh_session=" + who.token, origin: hub.url })

// The path is sent exactly as written; nothing on this side normalizes it.
const call = (method: string, path: string, options: { readonly as?: Person; readonly headers?: Record<string, string>; readonly body?: unknown } = {}) =>
  new Promise<Answer>((resolve, reject) => {
    const payload = options.body === undefined ? undefined
      : Buffer.isBuffer(options.body) ? options.body
      : Buffer.from(typeof options.body === "string" ? options.body : JSON.stringify(options.body))
    const request = http.request({
      host: "127.0.0.1", port, method, path,
      headers: {
        ...(options.as ? { authorization: "Bearer " + options.as.token } : {}),
        ...(payload === undefined ? {} : { "content-type": "application/json", "content-length": payload.byteLength }),
        ...options.headers,
      },
    }, response => {
      const chunks: Buffer[] = []
      response.on("data", (chunk: Buffer) => { chunks.push(chunk) })
      response.on("end", () => {
        const body = Buffer.concat(chunks)
        const text = body.toString("utf8")
        let json: Record<string, unknown> = {}
        try {
          const parsed: unknown = JSON.parse(text)
          if (parsed !== null && typeof parsed === "object") json = parsed as Record<string, unknown>
        } catch { /* Not a JSON body. */ }
        resolve({ status: response.statusCode ?? 0, headers: response.headers, body, text, json })
      })
    })
    request.on("error", reject)
    request.end(payload)
  })

const openScratch = async (who: Person) => {
  const opened = await call("POST", "/api/sandboxes/open", { as: who, body: { kind: "empty" } })
  expect(opened.status).toBe(201)
  return { sandbox: opened.json["sandbox"] as Sandbox, quota: opened.json["quota"] as Quota }
}
const openRepository = async (who: Person, org: string, repo: string) =>
  call("POST", "/api/sandboxes/open", { as: who, body: { kind: "repo", org, repo } })
const fork = (who: Person, sandboxId: string, branch?: string) =>
  call("POST", "/api/sandboxes/" + sandboxId + "/fork", { as: who, body: branch === undefined ? {} : { branch } })
const stop = (who: Person, sandboxId: string) => call("POST", "/api/sandboxes/" + sandboxId + "/stop", { as: who })
const exec = async (who: Person, sandboxId: string, command: string) => {
  const ran = await call("POST", "/api/sandboxes/" + sandboxId + "/exec", { as: who, body: { command } })
  expect([ran.status, ran.json["error"]]).toEqual([200, undefined])
  return ran.json as unknown as { readonly exitCode: number; readonly output: string; readonly durationMs: number }
}
const refusal = (answer: Answer) => [answer.status, answer.json["code"] ?? answer.json["error"]]
const listed = async (who: Person, query: string) => {
  const answer = await call("GET", "/api/sandboxes" + query, { as: who })
  expect(answer.status).toBe(200)
  return answer.json["sandboxes"] as ReadonlyArray<Sandbox>
}
const createRepository = (who: Person, body: Record<string, unknown>) =>
  call("POST", "/api/hub/v1/repos", { headers: { cookie: browser(who).cookie }, body })

beforeAll(async () => {
  for (const name of ["GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET"]) {
    savedEnv[name] = process.env[name]
    delete process.env[name]
  }
  root = await mkdtemp(join(tmpdir(), "sh-site-journeys-"))
  const dist = join(root, "dist")
  await mkdir(join(dist, "assets"), { recursive: true })
  await writeFile(join(root, "secret.txt"), secret)
  await writeFile(join(dist, "index.html"), shell)
  for (const [name, html] of Object.entries(pages)) await writeFile(join(dist, name), html)
  await writeFile(join(dist, "sw.js"), "// a legacy service worker that must never be served\n")
  await writeFile(join(dist, "icon.svg"), "<svg xmlns=\"http://www.w3.org/2000/svg\"/>\n")
  await writeFile(join(dist, "assets", "app.js"), script)
  await writeFile(join(dist, "assets", "app.css"), "body { margin: 0 }\n")
  await writeFile(join(dist, "assets", "notes.txt"), "plain notes\n")
  await writeFile(join(dist, "assets", "data.bin"), binary)
  hub = await startLocalServer({
    port: 0, host: "127.0.0.1", dataDir: join(root, "data"), staticDir: dist, sourceReader: offlineSource,
    publicApprovedRepositories: "acme/journeys,acme/second,mrdoob/three.js", repositoryProvisioners: "will",
    auth: { sessionSecret, allowDevLogin: true, maintainerLogins: new Set(["will"]) },
  })
  port = Number(new URL(hub.url).port)

  // The operator brings one repository online; its shared main sandbox is opened once.
  provisioner = await signIn("will", "maintainer")
  expect((await createRepository(provisioner, { org: "acme", name: "journeys", visibility: "public" })).status).toBe(201)
  const main = await openRepository(provisioner, "acme", "journeys")
  expect(main.status).toBe(201)
  mainId = (main.json["sandbox"] as Sandbox).id
}, 60_000)

afterAll(async () => {
  await hub?.close()
  if (root) await rm(root, { recursive: true, force: true })
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
}, 60_000)

describe("visiting the site", () => {
  // 1
  it("opens one application shell at the landing page, the app and any repository URL, sealed against framing", async () => {
    const ids = new Set<string>()
    for (const path of ["/", "/index.html", "/app", "/app/sb-123", "/host", "/acme/journeys", "/acme/journeys/sb-123", "/no/such/page/anywhere"]) {
      const page = await call("GET", path)
      expect([path, page.status, page.text]).toEqual([path, 200, shell])
      expect(page.headers).toMatchObject({
        "content-type": "text/html; charset=utf-8",
        "cache-control": "public, max-age=0, must-revalidate",
        "content-security-policy": "frame-ancestors 'none'",
        "x-frame-options": "DENY",
      })
      const id = String(page.headers["x-smithers-request-id"])
      expect(id).toMatch(uuid)
      ids.add(id)
    }
    expect(ids.size).toBe(8)
    // A link checker's HEAD gets the same answer without the document.
    const head = await call("HEAD", "/acme/journeys")
    expect([head.status, head.body.byteLength, head.headers["x-frame-options"]]).toEqual([200, 0, "DENY"])
  })

  // 2
  it("loads built assets with their media types and gets a plain 404, never the shell, for a missing one", async () => {
    const assets: ReadonlyArray<readonly [string, string, Buffer]> = [
      ["/assets/app.js", "application/javascript; charset=utf-8", Buffer.from(script)],
      ["/assets/app.css", "text/css; charset=utf-8", Buffer.from("body { margin: 0 }\n")],
      ["/assets/notes.txt", "text/plain; charset=utf-8", Buffer.from("plain notes\n")],
      ["/icon.svg", "image/svg+xml", Buffer.from("<svg xmlns=\"http://www.w3.org/2000/svg\"/>\n")],
      ["/assets/data.bin", "application/octet-stream", binary],
    ]
    for (const [path, type, bytes] of assets) {
      const asset = await call("GET", path)
      expect([path, asset.status, asset.headers["content-type"]]).toEqual([path, 200, type])
      expect(asset.body.equals(bytes), path).toBe(true)
    }
    for (const path of ["/assets/missing.js", "/assets/app.js.map", "/assets", "/assets/", "/favicon.ico", "/robots.txt", "/acme/journeys/extra/app.js"]) {
      const missing = await call("GET", path)
      expect([path, missing.status, missing.text]).toEqual([path, 404, "Not found"])
    }
  })

  // 3
  it("serves each marketing page at its clean URL and falls back to the shell beside it", async () => {
    for (const [file, html] of Object.entries(pages)) {
      const name = file.replace(".html", "")
      for (const path of ["/" + name, "/" + name + "/", "/" + file]) {
        const page = await call("GET", path)
        expect([path, page.status, page.text, page.headers["content-type"]]).toEqual([path, 200, html, "text/html; charset=utf-8"])
      }
    }
    for (const path of ["/pricing/plans", "/pricingx", "/agents/setup/now"]) {
      expect([path, (await call("GET", path)).text]).toEqual([path, shell])
    }
  })

  // 4
  it("opens a repository named like a file as a page but never answers a script or style load with HTML", async () => {
    expect((await call("GET", "/api/repos/mrdoob/three.js/admission")).json).toEqual({ approved: true })
    const navigations: ReadonlyArray<Record<string, string>> = [
      {},
      { accept: "text/html,application/xhtml+xml,*/*;q=0.8" },
      { accept: "*/*", "sec-fetch-dest": "document" },
      { accept: "application/javascript", "sec-fetch-dest": "iframe" },
      { accept: "text/html;q=0.5" },
    ]
    const subresources: ReadonlyArray<Record<string, string>> = [
      { accept: "*/*", "sec-fetch-dest": "script" },
      { accept: "text/html", "sec-fetch-dest": "style" },
      { accept: "application/javascript" },
      { accept: "text/html;q=0, */*" },
    ]
    for (const path of ["/mrdoob/three.js", "/MrDoob/Three.js", "/app/repos/api/three.js"]) {
      for (const headers of navigations) {
        const page = await call("GET", path, { headers })
        expect([path, headers, page.status, page.text]).toEqual([path, headers, 200, shell])
        expect(page.headers).toMatchObject({ vary: "Accept, Sec-Fetch-Dest", "cache-control": "no-store", "x-frame-options": "DENY" })
      }
      for (const headers of subresources) {
        const miss = await call("GET", path, { headers })
        expect([path, headers, miss.status, miss.text]).toEqual([path, headers, 404, "Not found"])
        expect(miss.headers).toMatchObject({ vary: "Accept, Sec-Fetch-Dest", "cache-control": "no-store" })
        expect(String(miss.headers["x-smithers-request-id"])).toMatch(uuid)
      }
    }
    // Its sandbox URL has no file suffix and is an ordinary page; a deeper file never is.
    expect((await call("GET", "/mrdoob/three.js/sb-1", { headers: { "sec-fetch-dest": "script" } })).text).toBe(shell)
    expect((await call("GET", "/mrdoob/three.js/build/three.js")).status).toBe(404)
  })

  // 5
  it("never reads outside the built site, however the path is spelled", async () => {
    const tricks = [
      "/..%2Fsecret.txt", "/..%2f..%2Fsecret.txt", "/assets/..%2F..%2Fsecret.txt", "/assets/%2E%2E%2F%2E%2E%2Fsecret.txt",
      "/%2e%2e/secret.txt", "/../secret.txt", "/assets/../../secret.txt", "/..%5Csecret.txt", "/assets/app.js%00.txt", "/secret.txt",
    ]
    for (const path of tricks) {
      const answer = await call("GET", path)
      expect([path, answer.status]).toEqual([path, 404])
      expect(answer.text, path).not.toContain(secret)
    }
    const malformed = await call("GET", "/assets/%zz.js")
    expect([malformed.status, malformed.text]).toEqual([400, "Bad request"])
    // A dotted path that stays inside the site is still just a path.
    expect((await call("GET", "/assets/../assets/app.js")).text).toBe(script)
    expect((await call("GET", "/assets/app.js")).text).toBe(script)
  })

  // 6
  it("replaces a stale service worker with the kill switch whatever file the build contains", async () => {
    for (const path of ["/sw.js", "/sw.js?v=legacy"]) {
      const worker = await call("GET", path)
      expect([worker.status, worker.text]).toEqual([200, SW_KILL_SWITCH_JS])
      expect(worker.headers).toMatchObject({
        "content-type": "application/javascript; charset=utf-8",
        "cache-control": "no-store, no-cache, must-revalidate",
        "service-worker-allowed": "/",
      })
      expect(String(worker.headers["x-smithers-request-id"])).toMatch(uuid)
    }
    expect(SW_KILL_SWITCH_JS).toContain("registration.unregister()")
  })

  // 7
  it("stamps every page and API answer with a request ID, the caller's own when it is well formed", async () => {
    const who = await person()
    const mine = "0d9c4f3e-7a61-4c2b-9f10-5e6d7c8b9a01"
    const health = await call("GET", "/api/health", { headers: { "x-smithers-request-id": mine } })
    expect([health.status, health.json, health.headers["x-smithers-request-id"]]).toEqual([200, { ok: true, service: "smithers-sh" }, mine])
    expect((await call("GET", "/", { headers: { "x-smithers-request-id": mine.toUpperCase() } })).headers["x-smithers-request-id"]).toBe(mine.toUpperCase())

    const answers = [
      await call("GET", "/api/sandboxes", { headers: { "x-smithers-request-id": mine } }),
      await call("GET", "/api/no-such-route", { as: who, headers: { "x-smithers-request-id": mine } }),
      await call("POST", "/api/sandboxes/open", { as: who, body: "{broken", headers: { "x-smithers-request-id": mine } }),
    ]
    expect(answers.map(answer => [answer.status, answer.headers["x-smithers-request-id"]])).toEqual([[401, mine], [404, mine], [400, mine]])

    const minted = new Set<string>()
    for (const supplied of ["not-a-uuid", "", mine.slice(1), "0d9c4f3e-7a61-0c2b-9f10-5e6d7c8b9a01", undefined, undefined]) {
      const answer = await call("GET", "/api/health", supplied === undefined ? {} : { headers: { "x-smithers-request-id": supplied } })
      const id = String(answer.headers["x-smithers-request-id"])
      expect(id).toMatch(uuid)
      expect(id).not.toBe(supplied)
      minted.add(id)
    }
    expect(minted.size).toBe(6)
  })
})

describe("signing in", () => {
  // 8
  it("signs a developer in with the role their login deserves and shows them their own account", async () => {
    const anonymous = await call("GET", "/api/session")
    expect([anonymous.status, anonymous.json]).toEqual([200, { authenticated: false, user: null, quota: null, authMode: "dev" }])

    const account = async (query: string) => {
      const redirect = await call("GET", "/auth/github" + query)
      const cookie = String(redirect.headers["set-cookie"]?.[0])
      const session = await call("GET", "/api/session", { headers: { cookie: cookie.split(";")[0] ?? "" } })
      return { status: redirect.status, location: redirect.headers.location, cookie, user: session.json["user"], quota: session.json["quota"] as Quota }
    }
    const operator = await account("")
    expect([operator.status, operator.location]).toEqual([302, "/app"])
    expect(operator.cookie).toMatch(/^smithers_sh_session=[^;]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=2592000$/)
    expect(operator.user).toEqual({ id: "dev:will", login: "will", avatarUrl: "https://github.com/will.png?size=64", role: "maintainer" })
    expect(operator.quota.unlimited).toBe(true)

    // A maintainer can try the product as an ordinary user; nobody can talk their way up.
    expect((await account("?login=will&role=user")).user).toMatchObject({ login: "will", role: "user" })
    expect((await account("?login=WILL")).user).toMatchObject({ login: "WILL", role: "maintainer" })
    expect((await account("?login=mallory&role=admin")).user).toMatchObject({ login: "mallory", role: "user" })
    const visitor = await account("?login=Ada%20L&returnTo=%2Fpricing")
    expect(visitor.location).toBe("/pricing")
    expect(visitor.user).toEqual({ id: "dev:Ada L", login: "Ada L", avatarUrl: "https://github.com/Ada%20L.png?size=64", role: "user" })
    expect(visitor.quota).toMatchObject({ activeSandboxes: 0, forksToday: 0, unlimited: false })
  })

  // 9
  it("hands a signed-in person a week-long token that drives sandboxes from a CLI but is not a browser session", async () => {
    const owner = await person()
    const minted = await call("POST", "/api/tokens", { as: owner, body: {} })
    expect(minted.status).toBe(200)
    const token = String(minted.json["token"])
    expect(minted.json).toEqual({
      token,
      user: owner.user,
      mcpUrl: hub.url + "/api/mcp",
      cliAttachExample: "SMITHERS_TOKEN=<token> smithers-sh attach --url " + hub.url,
    })
    const claims = JSON.parse(Buffer.from(token.split(".")[0] ?? "", "base64url").toString("utf8")) as { readonly purpose: string; readonly exp: number; readonly login: string }
    expect([claims.purpose, claims.login]).toEqual(["delegated", owner.user.login])
    expect(Math.abs(claims.exp - (Date.now() / 1000 + 7 * 24 * 3600))).toBeLessThan(120)

    const cli: Person = { user: owner.user, token }
    const { sandbox } = await openScratch(cli)
    expect(sandbox.ownerLogin).toBe(owner.user.login)
    expect((await exec(cli, sandbox.id, "echo cli-$((6*7))")).output).toBe("cli-42\n")
    // The same token in a cookie is nobody, and it cannot mint another.
    expect(refusal(await call("GET", "/api/sandboxes", { headers: { cookie: "smithers_sh_session=" + token } }))).toEqual([401, "UnauthorizedError"])
    expect(refusal(await call("POST", "/api/tokens", { as: cli, body: {} }))).toEqual([403, "session_required"])
  })

  // 10
  it("mints a storage token with a ready-to-paste mount command for exactly the repositories asked for", async () => {
    const owner = await signIn("ada lovelace", "user")
    const scoped = await call("POST", "/api/hub/token", { as: owner, body: { repos: ["acme/journeys"] } })
    expect(scoped.status).toBe(200)
    const token = String(scoped.json["token"])
    expect(scoped.json).toEqual({
      token,
      actor: "ada-lovelace",
      hubUrl: hub.url + "/api/hub",
      repos: ["acme/journeys"],
      mountExample: "SFS_HUB_TOKEN=<token> sfsd daemon --hub " + hub.url + "/api/hub --actor ada-lovelace --sandbox sb-local --mode nfs",
    })
    const verified = verifyAuthToken(deriveCitcHubSecret(sessionSecret), token, Date.now())
    if (!verified.ok) throw new Error("The minted storage token did not verify: " + verified.reason)
    expect([verified.payload.actor, verified.payload.repos, verified.payload.expMs - verified.payload.iatMs]).toEqual(["ada-lovelace", ["acme/journeys"], 86_400_000])

    const inventory = await call("GET", "/api/hub/v1/repos", { headers: { authorization: "Bearer " + token } })
    expect(inventory.status).toBe(200)
    // Nothing outside the requested scope is ever listed to this token.
    expect((inventory.json["repos"] as ReadonlyArray<{ readonly id: string }>).filter(repo => repo.id !== "acme/journeys")).toEqual([])

    // Without a body the token is unscoped and says so by omission.
    const open = await call("POST", "/api/hub/token", { as: owner, body: "not json" })
    expect([open.status, open.json["actor"], "repos" in open.json]).toEqual([200, "ada-lovelace", false])
    expect(refusal(await call("POST", "/api/hub/token", { as: owner, body: {}, headers: { origin: "https://evil.example" } }))).toEqual([403, "session_required"])
  })
})

describe("working in sandboxes", () => {
  // 11
  it("returns to the same scratch sandbox on every visit until it is stopped", async () => {
    const owner = await person()
    const first = await openScratch(owner)
    await exec(owner, first.sandbox.id, "echo kept > note.txt")
    const again = await openScratch(owner)
    expect([again.sandbox.id, again.quota.activeSandboxes]).toEqual([first.sandbox.id, 1])
    expect((await exec(owner, again.sandbox.id, "cat note.txt")).output).toBe("kept\n")

    const stopped = await stop(owner, first.sandbox.id)
    expect([stopped.status, (stopped.json["sandbox"] as Sandbox).status, (stopped.json["quota"] as Quota).activeSandboxes]).toEqual([200, "stopped", 0])
    // Stop is safe to repeat, and the stopped record stays readable.
    expect(((await stop(owner, first.sandbox.id)).json["sandbox"] as Sandbox).status).toBe("stopped")
    expect(((await call("GET", "/api/sandboxes/" + first.sandbox.id, { as: owner })).json["sandbox"] as Sandbox).status).toBe("stopped")

    const fresh = await openScratch(owner)
    expect(fresh.sandbox.id).not.toBe(first.sandbox.id)
    expect(fresh.quota.activeSandboxes).toBe(1)
    expect((await exec(owner, fresh.sandbox.id, "ls | wc -l")).output.trim()).toBe("0")
    expect((await listed(owner, "?kind=empty")).map(sandbox => sandbox.id)).toEqual([fresh.sandbox.id])
  })

  // 12
  it("spends the daily fork allowance one fork at a time and is told which limit ran out", async () => {
    const owner = await person()
    const { sandbox } = await openScratch(owner)
    for (let made = 1; made <= 5; made++) {
      const forked = await fork(owner, sandbox.id, "try-" + made)
      expect([made, forked.status]).toEqual([made, 201])
      expect(forked.json["quota"]).toMatchObject({ activeSandboxes: 2, forksToday: made, maxForksPerDay: 5 })
      const done = await stop(owner, (forked.json["sandbox"] as Sandbox).id)
      expect([(done.json["sandbox"] as Sandbox).status, (done.json["quota"] as Quota).activeSandboxes]).toEqual(["stopped", 1])
    }
    const sixth = await fork(owner, sandbox.id, "try-6")
    expect([sixth.status, sixth.json]).toEqual([429, {
      error: "QuotaExceededError", metric: "forksToday", current: 5, limit: 5, message: "Daily fork limit reached (5/5).",
    }])
    // The refusal created nothing and the original still works.
    expect((await listed(owner, "?kind=empty")).map(entry => entry.id)).toEqual([sandbox.id])
    expect((await exec(owner, sandbox.id, "echo still-$((2+3))")).output).toBe("still-5\n")
  })

  // 13
  it("runs a command with its exit code, both output streams and its own identity intact", async () => {
    const [owner, stranger] = [await person(), await person()]
    const { sandbox } = await openScratch(owner)
    const failed = await exec(owner, sandbox.id, "echo to-stdout; echo to-stderr >&2; exit 7")
    expect(failed.exitCode).toBe(7)
    expect(failed.output.split("\n").filter(Boolean).sort()).toEqual(["to-stderr", "to-stdout"])
    expect(failed.durationMs).toBeGreaterThanOrEqual(0)

    expect(await exec(owner, sandbox.id, "true")).toMatchObject({ exitCode: 0, output: "" })
    expect((await exec(owner, sandbox.id, "definitely-not-a-command-" + process.pid)).exitCode).toBe(127)
    expect((await exec(owner, sandbox.id, "printf %s \"$SMITHERS_SANDBOX_ID\"")).output).toBe(sandbox.id)
    expect((await exec(owner, sandbox.id, "basename \"$PWD\"")).output).toBe(sandbox.id + "\n")
    // Each command is a fresh shell in the same directory.
    await exec(owner, sandbox.id, "LOCAL_ONLY=1; export LOCAL_ONLY; mkdir -p deep/dir && printf nested > deep/dir/file")
    expect((await exec(owner, sandbox.id, "printf '%s|%s' \"${LOCAL_ONLY:-unset}\" \"$(cat deep/dir/file)\"")).output).toBe("unset|nested")

    const outsider = await call("POST", "/api/sandboxes/" + sandbox.id + "/exec", { as: stranger, body: { command: "cat deep/dir/file" } })
    expect(refusal(outsider)).toEqual([403, "sandbox_read_only"])
    expect(outsider.text).not.toContain("nested")
  })

  // 14
  // This hub listens on an ephemeral port (port 0), so the address a sandbox is given must be
  // the port the hub actually bound, not the one it was asked for.
  it("gives sandbox commands a hub address they can reach", async () => {
    const owner = await person()
    const { sandbox } = await openScratch(owner)
    expect((await exec(owner, sandbox.id, "printf %s \"$SMITHERS_HUB_URL\"")).output).toBe(hub.url)
    const probe = "fetch(process.env.SMITHERS_HUB_URL + '/api/health').then(r => r.json()).then(j => console.log('hub-' + j.service), () => console.log('unreachable ' + process.env.SMITHERS_HUB_URL))"
    expect((await exec(owner, sandbox.id, "\"" + process.execPath + "\" -e \"" + probe + "\"")).output).toBe("hub-smithers-sh\n")
  })

  // 15
  it("shows the account's live numbers as a person opens, forks and stops sandboxes", async () => {
    const [owner, maintainer] = [await person(), await person("maintainer")]
    const account = async (who: Person) => (await call("GET", "/api/session", { as: who })).json
    expect(await account(owner)).toEqual({
      authenticated: true, user: owner.user, authMode: "dev",
      quota: { activeSandboxes: 0, maxSandboxes: 2, forksToday: 0, maxForksPerDay: 5, computeMinutesToday: 0, maxComputeMinutesPerDay: 120, unlimited: false },
    })
    const { sandbox } = await openScratch(owner)
    expect((await account(owner))["quota"]).toMatchObject({ activeSandboxes: 1, forksToday: 0 })
    const forked = (await fork(owner, sandbox.id)).json["sandbox"] as Sandbox
    // An unnamed fork is named after its owner.
    expect(forked.branch.startsWith(owner.user.login + "/")).toBe(true)
    expect((await account(owner))["quota"]).toMatchObject({ activeSandboxes: 2, forksToday: 1 })
    await stop(owner, forked.id)
    expect((await account(owner))["quota"]).toMatchObject({ activeSandboxes: 1, forksToday: 1, maxSandboxes: 2 })

    // A maintainer is counted the same way but never limited.
    const theirs = await openScratch(maintainer)
    for (const branch of ["one", "two"]) expect((await fork(maintainer, theirs.sandbox.id, branch)).status).toBe(201)
    expect((await account(maintainer))["quota"]).toMatchObject({ activeSandboxes: 3, forksToday: 2, unlimited: true })
  })
})

describe("working in a hosted repository", () => {
  // 16
  it("brings an approved repository online only when a provisioner asks for a public one", async () => {
    const visitor = await person()
    const request = { org: "acme", name: "second", visibility: "public" }
    expect((await call("GET", "/api/repos/acme/second/admission")).json).toEqual({ approved: true })
    // Approval alone hosts nothing: there is no main sandbox to open yet.
    const early = await openRepository(visitor, "acme", "second")
    expect(early.status).toBeGreaterThanOrEqual(400)
    expect(early.json["sandbox"]).toBeUndefined()

    expect((await createRepository(visitor, request)).status).toBe(403)
    expect((await createRepository(provisioner, { ...request, name: "unlisted" })).status).toBe(403)
    expect((await createRepository(provisioner, { ...request, visibility: "private" })).status).toBe(403)
    expect([401, 403]).toContain((await call("POST", "/api/hub/v1/repos", { body: request })).status)
    expect((await openRepository(visitor, "acme", "second")).status).toBeGreaterThanOrEqual(400)

    expect((await createRepository(provisioner, request)).status).toBe(201)
    const inventory = await call("GET", "/api/hub/v1/repos", { headers: { cookie: browser(provisioner).cookie } })
    expect((inventory.json["repos"] as ReadonlyArray<{ readonly id: string }>).map(repo => repo.id).sort()).toEqual(["acme/journeys", "acme/second"])

    const opened = await openRepository(visitor, " ACME ", "Second.git")
    expect(opened.status).toBe(201)
    expect(opened.json["sandbox"]).toMatchObject({
      id: "main-acme-second", kind: "repo", isMain: true, branch: "main", repo: { org: "acme", repo: "second", defaultBranch: "main" },
    })
    // Looking at shared main costs the visitor nothing.
    expect(opened.json["quota"]).toMatchObject({ activeSandboxes: 0, forksToday: 0 })
  })

  // 17
  it("lets everyone read shared main, only maintainers run it, and gives each person a fork of their own", async () => {
    const [author, stranger, maintainer] = [await person(), await person(), await person("maintainer")]
    const seen = await openRepository(author, "acme", "journeys")
    expect([seen.status, (seen.json["sandbox"] as Sandbox).id, (seen.json["sandbox"] as Sandbox).isMain]).toEqual([201, mainId, true])
    expect(mainId).toBe("main-acme-journeys")

    const onMain = await call("POST", "/api/sandboxes/" + mainId + "/exec", { as: author, body: { command: "echo nope" } })
    expect(refusal(onMain)).toEqual([403, "main_maintainer_only"])
    expect(refusal(await stop(author, mainId))).toEqual([403, "cannot_stop_main"])
    expect(refusal(await stop(maintainer, mainId))).toEqual([403, "cannot_stop_main"])
    expect((await exec(maintainer, mainId, "echo main-$((20+1))")).output).toBe("main-21\n")

    const forked = await fork(author, mainId, " feature/x y! ")
    expect(forked.status).toBe(201)
    const mine = forked.json["sandbox"] as Sandbox
    expect(mine).toMatchObject({
      kind: "repo", isMain: false, branch: "feature/x-y", parentSandboxId: mainId, ownerId: author.user.id, ownerLogin: author.user.login,
      repo: { org: "acme", repo: "journeys", defaultBranch: "main" }, status: "ready",
    })
    expect(forked.json["quota"]).toMatchObject({ activeSandboxes: 1, forksToday: 1 })
    expect((await exec(author, mine.id, "echo fork-$((4*4)) > made.txt; cat made.txt")).output).toBe("fork-16\n")
    // The fork is the author's: a stranger may not run in it, a maintainer may.
    expect(refusal(await call("POST", "/api/sandboxes/" + mine.id + "/exec", { as: stranger, body: { command: "cat made.txt" } }))).toEqual([403, "sandbox_read_only"])
    expect((await exec(maintainer, mine.id, "cat made.txt")).output).toBe("fork-16\n")
    expect(refusal(await stop(stranger, mine.id))).toEqual([403, "sandbox_read_only"])
  })

  // 18
  it("lists each person's own scratch work and the repository's sandboxes to everyone", async () => {
    const [ann, ben, maintainer] = [await person(), await person(), await person("maintainer")]
    const annScratch = (await openScratch(ann)).sandbox.id
    const benScratch = (await openScratch(ben)).sandbox.id
    const annFork = ((await fork(ann, mainId, "ann-topic")).json["sandbox"] as Sandbox).id
    const ids = async (who: Person, query: string) => (await listed(who, query)).map(sandbox => sandbox.id)
    const among = (all: ReadonlyArray<string>) => [annScratch, benScratch, annFork, mainId].filter(id => all.includes(id))

    expect(among(await ids(ann, "?kind=empty"))).toEqual([annScratch])
    expect(among(await ids(ben, "?kind=empty"))).toEqual([benScratch])
    expect(among(await ids(maintainer, "?kind=empty"))).toEqual([annScratch, benScratch])
    expect(among(await ids(ann, ""))).toEqual([annScratch, annFork, mainId])
    expect(among(await ids(ben, "?kind=repo"))).toEqual([annFork, mainId])

    for (const query of ["?org=acme&repo=journeys", "?org=ACME&repo=Journeys.git", "?org=acme&repo=journeys&kind=repo"]) {
      for (const who of [ann, ben]) {
        const repository = await listed(who, query)
        expect(repository[0]?.id).toBe(mainId)
        expect(among(repository.map(sandbox => sandbox.id))).toEqual([annFork, mainId])
        expect(repository.every(sandbox => sandbox.repo?.org === "acme" && sandbox.repo.repo === "journeys")).toBe(true)
      }
    }
    expect(await ids(ann, "?org=acme&repo=journeys&kind=empty")).toEqual([])
    expect(refusal(await call("GET", "/api/sandboxes?org=acme&repo=missing", { as: ann }))).toEqual([200, undefined])
    expect(await ids(ann, "?org=acme&repo=missing")).toEqual([])

    await stop(ann, annFork)
    expect(among(await ids(ben, "?org=acme&repo=journeys"))).toEqual([mainId])
    expect(among(await ids(ann, ""))).toEqual([annScratch, mainId])
  })

  // 19
  it("records a fork's commit on the fork alone, addressed by the digest of what was uploaded", async () => {
    const author = await person()
    const tab = { cookie: browser(author).cookie }
    const mine = (await fork(author, mainId, "commit-topic")).json["sandbox"] as Sandbox
    const mainBefore = await call("GET", "/api/hub/v1/repos/acme/journeys/refs/main", { headers: tab })
    expect(mainBefore.status).toBe(200)

    const mounted = await call("GET", "/api/hub/v1/sandboxes/" + mine.id, { headers: tab })
    expect(mounted.status).toBe(200)
    const mount = (mounted.json["mounts"] as ReadonlyArray<{ readonly ref: string; readonly baseCommitId: string }>)[0]
    if (mount === undefined) throw new Error("The fork has no repository mount")
    expect(mount.baseCommitId).toBe(mainBefore.json["commitId"])

    const content = Buffer.from("journey file " + mine.id + "\n")
    const digest = createHash("sha256").update(content).digest("hex")
    const upload = () => call("PUT", "/api/hub/v1/blobs/auto", { headers: { ...tab, "content-type": "application/octet-stream" }, body: content })
    expect([(await upload()).status, (await upload()).json["sha256"]]).toEqual([201, digest])

    const change = { message: "Add a journey file", delta: [{ op: "put", path: "docs/journey.txt", sha256: digest, mode: 0o100644 }] }
    const committed = await call("POST", "/api/hub/v1/repos/acme/journeys/commits", {
      headers: tab, body: { ...change, targetRef: mount.ref, expectedHeadCommitId: mount.baseCommitId },
    })
    expect(committed.status).toBe(201)
    const tree = await call("GET", "/api/hub/v1/repos/acme/journeys/commits/" + String(committed.json["commitId"]) + "/tree.json", { headers: tab })
    expect(tree.status).toBe(200)
    expect(tree.json["entries"]).toContainEqual(expect.objectContaining({ path: "docs/journey.txt", sha256: digest }))

    // The author may not write main, and main has not moved.
    const direct = await call("POST", "/api/hub/v1/repos/acme/journeys/commits", { headers: browser(author), body: { ...change, targetRef: "main" } })
    expect(direct.status).toBe(403)
    expect((await call("GET", "/api/hub/v1/repos/acme/journeys/refs/main", { headers: tab })).json["commitId"]).toBe(mainBefore.json["commitId"])
  })

  // 20
  it("reserves adding a repository for a person at their own keyboard", async () => {
    const operator = await person("maintainer")
    const add = "/api/repos/acme/addable/add"
    expect(refusal(await call("GET", "/api/repos/acme/addable/source"))).toEqual([401, "UnauthorizedError"])
    for (const path of ["/api/repos/bad%20org/addable/source", "/api/repos/%zz/addable/source", "/api/repos/acme/../add"]) {
      const answer = await call("GET", path, { as: operator })
      expect([path, answer.status]).toEqual([path, path.includes("..") ? 404 : 400])
      if (answer.status === 400) expect(answer.json).toEqual({ error: "invalid_repository" })
    }
    expect([(await call("POST", "/api/repos/acme/addable/source", { as: operator, body: {} })).json, (await call("GET", add, { as: operator })).json])
      .toEqual([{ error: "method_not_allowed" }, { error: "method_not_allowed" }])
    expect((await call("DELETE", add + "/launch", { as: operator })).status).toBe(405)

    // A token, another site's page and a request with no origin are not a person.
    const impostors: ReadonlyArray<Parameters<typeof call>[2]> = [
      { as: operator, body: {} },
      { headers: { ...browser(operator), origin: "https://evil.example" }, body: {} },
      { headers: { cookie: browser(operator).cookie }, body: {} },
      { headers: { ...browser(operator), "sec-fetch-site": "cross-site" }, body: {} },
      { as: operator, headers: browser(operator), body: {} },
    ]
    for (const options of impostors) {
      expect((await call("POST", add, options)).json).toEqual({ error: "person_required", message: "A person must add the repository." })
    }
    // The person gets as far as being asked which request to launch.
    for (const body of [{}, { requestId: 7 }, "not json"]) {
      const launch = await call("POST", add + "/launch", { headers: browser(operator), body })
      expect([launch.status, launch.json]).toEqual([400, { error: "invalid_request", message: "An add request ID is required." }])
    }
    expect((await call("GET", "/api/repos/acme/addable/admission")).json).toEqual({ approved: false })
  })
})
