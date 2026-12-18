/**
 * True 2-client remote CAS reuse E2E over the real `smthrs` CLI:
 * 1. Client A builds & tests in Workspace A, populating a loopback HTTP CAS + AC server.
 * 2. Client B in an isolated clean Workspace B with an empty local cache and a read-only
 *    token hits 100% from remote CAS, executes zero build/test commands, and restores exact
 *    small and multi-chunk outputs byte-for-byte on disk.
 * 3. Editing an input in Client B causes an accurate cache miss and local execution, while
 *    read-only publication refusal (403) degrades gracefully without failing the build.
 */
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterAll, describe, expect, it } from "vitest"

const smthrsBin = fileURLToPath(new URL("../../../bin/smithers.mjs", import.meta.url))
const targetsPackage = fileURLToPath(new URL("../../targets", import.meta.url))

const cleanupPaths: Array<string> = []
afterAll(() => {
  for (const path of cleanupPaths.splice(0)) rmSync(path, { recursive: true, force: true })
})

const makeTemp = (prefix: string): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  cleanupPaths.push(dir)
  return dir
}

const write = (root: string, rel: string, content: string): void => {
  const full = join(root, rel)
  mkdirSync(dirname(full), { recursive: true })
  writeFileSync(full, content, "utf8")
}

const readBody = (req: IncomingMessage): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    const chunks: Array<Buffer> = []
    req.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
    req.on("end", () => resolve(Buffer.concat(chunks)))
    req.on("error", reject)
  })

describe("2-client remote CAS reuse via smthrs CLI E2E", () => {
  it("populates remote CAS from Client A and restores byte-exact outputs in clean Client B", async () => {
    const writeToken = "cas-write-token-alpha"
    const readToken = "cas-read-only-token-beta"
    const cas = new Map<string, Buffer>()
    const ac = new Map<string, Buffer>()
    const requests: Array<{ readonly method: string; readonly path: string; readonly status: number }> = []

    const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1")
      const auth = req.headers.authorization
      const isWriter = auth === `Bearer ${writeToken}`
      const isReader = auth === `Bearer ${readToken}`
      const method = req.method ?? "GET"

      const reply = (status: number, body?: string | Buffer) => {
        requests.push({ method, path: url.pathname, status })
        res.statusCode = status
        res.end(body)
      }

      if (!isWriter && !isReader) return reply(401)
      if (method === "PUT" && !isWriter) return reply(403)

      const body = await readBody(req)
      if (url.pathname.startsWith("/ac/")) {
        const key = decodeURIComponent(url.pathname.slice("/ac/".length))
        if (method === "PUT") {
          ac.set(key, body)
          return reply(200)
        }
        const entry = ac.get(key)
        return entry === undefined ? reply(404) : reply(200, entry)
      }
      if (url.pathname === "/cas/findMissing" && method === "POST") {
        const parsed = JSON.parse(body.toString("utf8")) as { readonly digests: ReadonlyArray<string> }
        return reply(200, JSON.stringify({ missing: parsed.digests.filter((d) => !cas.has(d)) }))
      }
      if (url.pathname.startsWith("/cas/")) {
        const digest = url.pathname.slice("/cas/".length)
        if (method === "PUT") {
          cas.set(digest, body)
          return reply(201)
        }
        const blob = cas.get(digest)
        return blob === undefined ? reply(404) : reply(200, blob)
      }
      return reply(404)
    })

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    try {
      const addr = server.address()
      if (addr === null || typeof addr === "string") throw new Error("missing loopback port")
      const cacheUrl = `http://127.0.0.1:${addr.port}`

      const setupClient = (label: string) => {
        const workspace = makeTemp(`smthrs-cas-${label}-ws-`)
        const cacheDir = makeTemp(`smthrs-cas-${label}-cache-`)
        const homeDir = makeTemp(`smthrs-cas-${label}-home-`)
        mkdirSync(join(workspace, "node_modules", "@smthrs"), { recursive: true })
        symlinkSync(targetsPackage, join(workspace, "node_modules", "@smthrs", "targets"), "dir")

        write(
          workspace,
          "WORKSPACE.ts",
          [
            `import { Smithers as S } from "@smthrs/targets"`,
            `export const Workspace = S.Workspace("two-client-cas", {`,
            `  repository: "git+https://example.invalid/two-client-cas.git",`,
            `  cache: S.Cache({`,
            `    directory: ".flows",`,
            `    outside: true,`,
            `    remote: S.RemoteCache.make({`,
            `      endpoint: "https://cache.example.invalid",`,
            `      read: S.Secret("SMITHERS_CACHE_READ_TOKEN"),`,
            `      write: S.Secret("SMITHERS_CACHE_WRITE_TOKEN")`,
            `    })`,
            `  }),`,
            `  host: S.Host({ bins: ["node", "sh"] })`,
            `})`,
            ""
          ].join("\n")
        )
        write(
          workspace,
          "PACKAGE.ts",
          [
            `import { Smithers as S } from "@smthrs/targets"`,
            `const build = S.Shell.Build({`,
            `  shell: "node scripts/build.mjs",`,
            `  data: [S.file("scripts/build.mjs"), S.file("src/input.txt")],`,
            `  outFiles: ["dist/bundle.txt", "dist/large.bin", "dist/nonce.txt"]`,
            `})`,
            `const test = S.Shell.Test({`,
            `  shell: "node scripts/verify.mjs",`,
            `  data: [build, S.file("scripts/verify.mjs"), S.file("src/input.txt")]`,
            `})`,
            `export const Package = S.Package({ targets: { build, test } })`,
            ""
          ].join("\n")
        )
        write(workspace, "src/input.txt", "hello-cas-v1\n")
        write(
          workspace,
          "scripts/build.mjs",
          [
            `import { randomUUID } from "node:crypto"`,
            `import { mkdirSync, readFileSync, writeFileSync } from "node:fs"`,
            `const input = readFileSync("src/input.txt", "utf8").trim()`,
            `mkdirSync("dist", { recursive: true })`,
            `writeFileSync("dist/bundle.txt", "built:" + input + "\\n")`,
            `writeFileSync("dist/nonce.txt", randomUUID() + "\\n")`,
            `// Emit > 1 MiB deterministic payload to exercise CAS chunking.`,
            `const pattern = Buffer.from(input + "|", "utf8")`,
            `const big = Buffer.alloc(1_200_000)`,
            `for (let i = 0; i < big.length; i++) big[i] = pattern[i % pattern.length]`,
            `writeFileSync("dist/large.bin", big)`,
            ""
          ].join("\n")
        )
        write(
          workspace,
          "scripts/verify.mjs",
          [
            `import { readFileSync } from "node:fs"`,
            `const bundle = readFileSync("dist/bundle.txt", "utf8").trim()`,
            `const expected = "built:" + readFileSync("src/input.txt", "utf8").trim()`,
            `if (bundle !== expected) process.exit(1)`,
            ""
          ].join("\n")
        )
        return { workspace, cacheDir, homeDir }
      }

      const runSmthrs = async (
        client: { readonly workspace: string; readonly cacheDir: string; readonly homeDir: string },
        token: string
      ) => {
        const res = await new Promise<{ readonly status: number; readonly stdout: string; readonly stderr: string }>(
          (resolve, reject) => {
            const child = spawn(
              process.execPath,
              [smthrsBin, "ci", "//...", "--format", "json", "--cache-dir", client.cacheDir],
              {
                cwd: client.workspace,
                stdio: ["ignore", "pipe", "pipe"],
                env: {
                  PATH: process.env["PATH"],
                  HOME: client.homeDir,
                  TMPDIR: client.homeDir,
                  SMITHERS_CACHE_URL: cacheUrl,
                  SMITHERS_CACHE_READ_TOKEN: token,
                  SMITHERS_CACHE_WRITE_TOKEN: token
                }
              }
            )
            let stdout = ""
            let stderr = ""
            child.stdout.on("data", (chunk) => {
              stdout += chunk.toString("utf8")
            })
            child.stderr.on("data", (chunk) => {
              stderr += chunk.toString("utf8")
            })
            child.on("error", reject)
            child.on("close", (code) => resolve({ status: code ?? -1, stdout, stderr }))
          }
        )
        expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0)
        return {
          json: JSON.parse(res.stdout) as {
            readonly ok: boolean
            readonly counts: {
              readonly hit: number
              readonly ran: number
              readonly failed: number
              readonly skipped: number
            }
            readonly results: ReadonlyArray<{ readonly label: string; readonly status: string }>
          },
          stderr: res.stderr
        }
      }

      const clientA = setupClient("a")
      const clientB = setupClient("b")

      // 1. Client A runs cold build & publishes artifacts + AC metadata to remote CAS.
      const runA = await runSmthrs(clientA, writeToken)
      expect(runA.json.ok).toBe(true)
      expect(runA.json.counts).toEqual({ hit: 0, ran: 2, failed: 0, skipped: 0 })
      expect(runA.stderr).not.toContain("remote cache publication skipped")
      expect(runA.stderr).not.toContain("remote cache disabled")
      const clientABundle = readFileSync(join(clientA.workspace, "dist/bundle.txt"), "utf8")
      const clientANonce = readFileSync(join(clientA.workspace, "dist/nonce.txt"), "utf8").trim()
      expect(clientANonce.length).toBeGreaterThan(10)
      const clientALargeHash = createHash("sha256").update(readFileSync(join(clientA.workspace, "dist/large.bin")))
        .digest("hex")
      expect(ac.size).toBeGreaterThanOrEqual(2)
      expect(cas.size).toBeGreaterThanOrEqual(2)

      // 2. Client B starts with zero dist/ and empty local cache; hits 100% remotely with read-only token.
      expect(existsSync(join(clientB.workspace, "dist"))).toBe(false)
      const requestsBeforeB = requests.length
      const runB = await runSmthrs(clientB, readToken)
      expect(runB.json.ok).toBe(true)
      expect(runB.json.counts).toEqual({ hit: 2, ran: 0, failed: 0, skipped: 0 })
      // Restored dist/nonce.txt matches Client A's UUID byte-for-byte, proving Client B did not re-run build.mjs.
      expect(readFileSync(join(clientB.workspace, "dist/nonce.txt"), "utf8").trim()).toBe(clientANonce)
      expect(readFileSync(join(clientB.workspace, "dist/bundle.txt"), "utf8")).toBe(clientABundle)
      const clientBLargeHash = createHash("sha256").update(readFileSync(join(clientB.workspace, "dist/large.bin")))
        .digest("hex")
      expect(clientBLargeHash).toBe(clientALargeHash)
      expect(requests.slice(requestsBeforeB).some((r) => r.method === "GET" && r.path.startsWith("/ac/"))).toBe(true)
      expect(requests.slice(requestsBeforeB).some((r) => r.method === "GET" && r.path.startsWith("/cas/"))).toBe(true)

      // 3. Changing input on Client B misses cleanly and degrades gracefully on read-only 403 upload refusal.
      write(clientB.workspace, "src/input.txt", "hello-cas-v2\n")
      const runBMiss = await runSmthrs(clientB, readToken)
      expect(runBMiss.json.ok).toBe(true)
      expect(runBMiss.json.counts).toEqual({ hit: 0, ran: 2, failed: 0, skipped: 0 })
      expect(readFileSync(join(clientB.workspace, "dist/bundle.txt"), "utf8")).toBe("built:hello-cas-v2\n")
      expect(readFileSync(join(clientB.workspace, "dist/nonce.txt"), "utf8").trim()).not.toBe(clientANonce)
      expect(runBMiss.stderr).toContain("remote cache publication refused")
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())))
    }
  }, 120_000)
})
