/** Two independent CLI processes, real sandboxed tools and the authenticated Worker HTTP handler. */
import { execFile, execFileSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { once } from "node:events"
import * as Fs from "node:fs/promises"
import { createServer } from "node:http"
import * as Os from "node:os"
import * as Path from "node:path"
import { promisify } from "node:util"
import { expect, it } from "vitest"
import { createHandler } from "../protocol.ts"
import { MemoryActionCache, MemoryContentStore } from "./MemoryStores.ts"

const root = Path.resolve(import.meta.dirname, "../../../../../..")
const bin = Path.join(root, "packages/ci/bin/smithers-ci.mjs")
const digest = (value: string) => createHash("sha256").update(value).digest("hex")
const reader = randomUUID()
const writer = randomUUID()
const revoked = randomUUID()

const fixture = async (directory: string) => {
  await Fs.mkdir(Path.join(directory, "node_modules/@smthrs"), { recursive: true })
  await Fs.symlink(Path.resolve(import.meta.dirname, "../../../targets"), Path.join(directory, "node_modules/@smthrs/targets"), "dir")
  const files = {
    ".gitignore": ".flows\nnode_modules\nout.txt\n",
    "in.txt": "content checked by another machine\n",
    "WORKSPACE.ts": `import { Smithers as S } from "@smthrs/targets"
if (Object.keys(process.env).some(name => name.startsWith("SMITHERS_CACHE_")) ||
  process.env.SMITHERS_CACHE_PEER || process.env.SMITHERS_CACHE_WRITE_TOKEN) throw Error("cache credential visible")
export const Workspace = S.Workspace("example", {
  repository: "git+https://example.invalid/peer.git",
  cache: S.Cache({ directory: ".flows" }),
  host: S.Host({ bins: ["sh"] })
})`,
    "PACKAGE.ts": `import { Smithers as S } from "@smthrs/targets"
const copy = S.Shell.Build({
  shell: 'test -z "$SMITHERS_CACHE_READ_TOKEN$SMITHERS_CACHE_WRITE_TOKEN$SMITHERS_CACHE_PEER" && cat in.txt > out.txt',
  data: [S.file("//in.txt")], outFiles: ["out.txt"]
})
export const Package = S.Package({ targets: { copy } })`
  }
  for (const [name, body] of Object.entries(files)) await Fs.writeFile(Path.join(directory, name), body)
  const git = (...args: Array<string>) => execFileSync("git", args, {
    cwd: directory,
    env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" }
  })
  git("init", "-q")
  git("add", ".")
  git("-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "fixture")
}

it.skipIf(process.platform === "win32")("warms a cold peer and verifies outputs without leaking into a protected check", async () => {
  const home = await Fs.realpath(await Fs.mkdtemp(Path.join(Os.tmpdir(), "smthrs-peers-")))
  const a = Path.join(home, "one")
  const b = Path.join(home, "two")
  const actionCache = new MemoryActionCache()
  const contentStore = new MemoryContentStore()
  const handle = createHandler({
    actionCache,
    contentStore,
    readTokenHash: digest(reader),
    writeTokenHash: digest(writer)
  })
  const events: Array<string> = []
  const server = createServer(async (req, res) => {
    const chunks: Array<Buffer> = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk))
    const method = req.method!
    const response = await handle(new Request("https://cache.invalid" + req.url, {
      method,
      headers: req.headers as Record<string, string>,
      ...(chunks.length ? { body: Buffer.concat(chunks) } : {})
    }))
    events.push(`${method} ${req.url} ${response.status}`)
    res.writeHead(response.status, Object.fromEntries(response.headers))
    res.end(Buffer.from(await response.arrayBuffer()))
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  try {
    await fixture(a)
    await fixture(b)
    const address = server.address()
    if (!address || typeof address === "string") throw Error("no loopback listener")
    const run = async (cwd: string, publish: boolean | "revoked", ...args: Array<string>) => {
      const env = {
        HOME: home, PATH: process.env.PATH, TMPDIR: process.env.TMPDIR,
        // Reuse only compiler output. These six independent CLI launches
        // must still read and write their own workspace action caches.
        NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE,
        VIBELANG_CACHE_DIR: process.env.VIBELANG_CACHE_DIR,
        SMITHERS_CACHE_URL: `http://127.0.0.1:${address.port}`,
        SMITHERS_CACHE_READ_TOKEN: publish === "revoked" ? revoked : reader,
        ...(publish === true ? { SMITHERS_CACHE_WRITE_TOKEN: writer } : {})
      }
      const { stdout, stderr } = await promisify(execFile)(process.execPath, [bin, "check", "--json", ...args], {
        cwd, env, timeout: 60_000
      })
      expect(stdout + stderr).not.toContain(reader)
      expect(stdout + stderr).not.toContain(writer)
      expect(stdout + stderr).not.toContain(revoked)
      const result = JSON.parse(stdout)
      expect(result.ok).toBe(true)
      if (result.peerCache) expect(stderr).toContain("peer cache active (configured, ")
      expect(await Fs.readFile(Path.join(cwd, "out.txt"), "utf8")).toBe(await Fs.readFile(Path.join(cwd, "in.txt"), "utf8"))
      return result
    }
    const first = await run(a, true)
    expect(first, JSON.stringify(events)).toMatchObject({ peerCache: { published: 1 }, results: [{ status: "ran" }] })
    expect(first.peerCache.uploaded).toBeGreaterThan(0)
    expect([...actionCache.entries.keys()][0]).toMatch(/^peer-[0-9a-f]{48}\/[0-9a-f]{64}$/)
    events.length = 0
    const second = await run(b, false)
    expect(second, JSON.stringify(events)).toMatchObject({ peerCache: { remoteHits: 1, published: 0 }, results: [{ status: "hit" }] })
    expect(second.peerCache.downloaded).toBe(first.peerCache.uploaded)
    expect(events.some((e) => e.startsWith("GET /cas/"))).toBe(true)
    expect(events.every((e) => e.startsWith("GET "))).toBe(true)
    events.length = 0
    const repeat = await run(b, false)
    expect(repeat).toMatchObject({ peerCache: { localHits: 1, uploaded: 0, downloaded: 0 }, results: [{ status: "hit" }] })
    const protectedRun = await run(b, true, "--stage", "merge")
    expect(protectedRun.results).toMatchObject([{ status: "ran" }])
    expect(protectedRun.peerCache).toBeUndefined()
    expect(events).toEqual([])
    const rejected = await run(b, "revoked")
    expect(rejected, JSON.stringify(events)).toMatchObject({
      peerCache: { unavailable: true, uploaded: 0, published: 0, localHits: 0 },
      results: [{ status: "ran" }]
    })
    expect(events).toHaveLength(1)
    expect(events[0]).toMatch(/^GET \/ac\/.* 401$/)
    events.length = 0
    await Fs.writeFile(Path.join(b, "in.txt"), "new bytes\n")
    const changed = await run(b, false)
    expect(changed).toMatchObject({ peerCache: { remoteHits: 0, published: 0 }, results: [{ status: "ran" }] })
    expect(events.every((e) => e.startsWith("GET "))).toBe(true)
    if (process.env["SMITHERS_BENCH_PEERS"] === "1") {
      console.log(JSON.stringify([first, second, repeat, protectedRun, rejected, changed].map(({ elapsedMs, peerCache }) => ({
        elapsedMs, peerCache
      }))))
    }
  } finally {
    const closed = once(server, "close")
    server.close()
    server.closeAllConnections()
    await closed
    // A CLI child can finish a write during recursive cleanup on a busy host.
    // Retry transient directory races briefly and still fail on persistent ones.
    await Fs.rm(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  }
}, 320_000)
