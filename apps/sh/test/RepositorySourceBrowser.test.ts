import { chromium, expect as browserExpect } from "@playwright/test"
import { Effect } from "effect"
import { createServer } from "vite"
import { resolve } from "node:path"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { describe, expect, it } from "vitest"
import { startLocalServer } from "../src/server/LocalServer.ts"
import { computeGitTreeOid, hashGitBlob, sha256Hex } from "../worker/citc/GitFormat.ts"
import { PublicSourceError, type PublicSource } from "../worker/PublicSource.ts"

/** Disposable source fixture, with real Git identities and verified immutable bytes.
 * No live GitHub, browser interception, or production resources. */
const sourceFixture = (release: Promise<void>) => {
  const content = new TextEncoder().encode("export const source = 'verified browser fixture'\n")
  const target = new TextEncoder().encode("src/index.ts")
  const entries = [
    { path: "src/index.ts", kind: "file" as const, mode: 0o100755, size: content.length, sha256: sha256Hex(content) },
    { path: "entry", kind: "symlink" as const, mode: 0o120000, size: target.length, sha256: sha256Hex(target), target: "src/index.ts" },
  ]
  const blobs = new Map([[hashGitBlob(content), content], [hashGitBlob(target), target]])
  const gitEntries = entries.map((entry) => ({ path: entry.path, sha: entry.kind === "file" ? hashGitBlob(content) : hashGitBlob(target), mode: entry.kind === "file" ? "100755" as const : "120000" as const, size: entry.size }))
  const counts = { resolves: 0, reads: 0 }
  const reader: PublicSource = {
    resolve: (owner, repo) => Effect.sync(() => { counts.resolves++; return { owner, repo, defaultBranch: "main", commitSha: "a".repeat(40), treeSha: computeGitTreeOid(entries, new Map([["src/index.ts", hashGitBlob(content)]])) } }),
    enumerate: () => Effect.succeed(gitEntries),
    readBlob: (_pin, entry) => Effect.promise(async () => { counts.reads++; await release; return blobs.get(entry.sha)! }),
  }
  return { reader, counts, content, entries }
}

describe("repository Add in real Chromium and local HTTP", () => {
  it("gates visits, honors one explicit Add, resumes the same persisted key after reload, and opens only at real completion", async () => {
    let release!: () => void
    const fixture = sourceFixture(new Promise<void>((resolve) => { release = resolve }))
    let retryAttempts = 0
    let retryAtMs = 0
    const reader: PublicSource = { ...fixture.reader, resolve: (owner, repo) => {
      if (repo === "retry" && ++retryAttempts === 1) {
        retryAtMs = Math.ceil(Date.now() / 1000) * 1000 + 3000
        return Effect.fail(new PublicSourceError({ code: "upstream_rate_limited", retryAtMs,
          message: `GitHub rate limit reached. Retry at ${new Date(retryAtMs).toUTCString()}.`, retryable: true }))
      }
      return fixture.reader.resolve(owner, repo)
    } }
    const api = await startLocalServer({ port: 0, publicApprovedRepositories: "e2e/source,e2e/awaiting,e2e/retry", repositoryProvisioners: "will", sourceReader: reader, auth: { allowDevLogin: true } })
    const cacheDir = await mkdtemp(resolve(tmpdir(), "sh-add-vite-"))
    const vite = await createServer({ configFile: false, root: resolve(import.meta.dirname, ".."), cacheDir, logLevel: "error", server: { port: 0, hmr: false, proxy: { "/api": { target: api.url, ws: true }, "/auth": { target: api.url } } } })
    await vite.listen()
    const url = vite.resolvedUrls!.local[0]!
    const browser = await chromium.launch({ headless: true })
    const page = await browser.newPage()
    const writes: string[] = []
    const sockets: string[] = []
    const errors: string[] = []
    const failedAssets: string[] = []
    page.on("response", (response) => {
      if (response.status() >= 400 && response.request().resourceType() === "script") {
        failedAssets.push(`${response.status()} ${new URL(response.url()).pathname.split("/").pop()}`)
      }
    })
    page.on("pageerror", (error) => errors.push(error.message))
    page.on("websocket", (socket) => { if (new URL(socket.url()).pathname.startsWith("/api/sandboxes/")) sockets.push(socket.url()) })
    page.on("request", (request) => { if (request.method() === "POST") writes.push(new URL(request.url()).pathname) })
    try {
      await page.goto(new URL("/auth/github?login=will&role=maintainer&returnTo=%2Fe2e%2Fsource", url).href)
      const add = page.getByRole("button", { name: "Add repo", exact: true })
      try {
        await add.waitFor()
      } catch (cause) {
        const session = await (await page.request.get(new URL("/api/session", url).href)).json()
        const admission = await (await page.request.get(new URL("/api/repos/e2e/source/admission", url).href)).json()
        const source = await (await page.request.get(new URL("/api/repos/e2e/source/source", url).href)).json()
        throw new Error(`Add screen failed: ${JSON.stringify({
          route: new URL(page.url()).pathname, authenticated: session.authenticated, approved: admission.approved,
          source: source.state, canAdd: source.canAdd, failedAssets, pageErrors: errors.length,
        })}`, { cause })
      }
      expect(await page.locator(".sh-terminal-host").count()).toBe(0)
      expect(writes).toEqual([])
      expect(sockets).toEqual([])
      expect(fixture.counts.resolves).toBe(0)
      await add.click()
      await page.getByRole("status").filter({ hasText: /Requested|Importing/ }).waitFor()
      await browserExpect.poll(() => fixture.counts.reads).toBeGreaterThan(0)
      expect(await page.locator(".sh-terminal-host").count()).toBe(0)
      expect(sockets).toEqual([])
      const statusBefore = await (await page.request.get(new URL("/api/repos/e2e/source/source", url).href)).json()
      expect(statusBefore.requestId).toBeTruthy()
      expect(statusBefore.state).toBe("importing")
      await page.reload()
      const retry = page.getByRole("button", { name: "Retry import", exact: true })
      await retry.waitFor()
      expect(writes.filter((path) => path.endsWith("/add"))).toHaveLength(1)
      expect(writes.filter((path) => path.endsWith("/add/launch"))).toHaveLength(1)
      expect(await page.locator(".sh-terminal-host").count()).toBe(0)
      release()
      // The original launch completes independently; a real person refreshes status.
      await browserExpect.poll(async () => (await (await page.request.get(new URL("/api/repos/e2e/source/source", url).href)).json()).state).toBe("ready")
      await page.getByRole("button", { name: "Refresh", exact: true }).click()
      await page.locator(".sh-terminal-host").waitFor()
      await page.locator(".sh-section-title").filter({ hasText: "live" }).waitFor()
      const final = await (await page.request.get(new URL("/api/repos/e2e/source/source", url).href)).json()
      expect(final.requestId).toBe(statusBefore.requestId)
      expect(final.sourceCommitOid).toBe("a".repeat(40))
      expect(fixture.counts.resolves).toBe(1)
      // Check persisted source through CitC; this is independent of the local PTY cwd.
      const ref = await (await page.request.get(new URL("/api/hub/v1/repos/e2e/source/refs/main", url).href)).json()
      expect(ref.commitId).toBeTruthy()
      const treeResponse = await page.request.get(new URL(`/api/hub/v1/repos/e2e/source/commits/${ref.commitId}/tree.json`, url).href)
      expect(treeResponse.status()).toBe(200)
      const body = await treeResponse.json()
      expect(body.entries.find((entry: { path: string }) => entry.path === "src/index.ts")).toMatchObject({ mode: 0o100755, sha256: sha256Hex(fixture.content) })
      const blob = await page.request.get(new URL(`/api/hub/v1/blobs/${sha256Hex(fixture.content)}`, url).href)
      expect(blob.status()).toBe(200)
      expect(new Uint8Array(await blob.body())).toEqual(fixture.content)
      expect(errors).toEqual([])
      // A signed-in nonoperator gets no mutation control or terminal on an unadded repo.
      const visitor = await browser.newPage()
      await visitor.goto(new URL("/auth/github?login=alice&role=user&returnTo=%2Fe2e%2Fawaiting", url).href)
      await visitor.getByRole("status").filter({ hasText: "Awaiting setup" }).waitFor()
      expect(await visitor.getByRole("button", { name: "Add repo", exact: true }).count()).toBe(0)
      expect(await visitor.locator(".sh-terminal-host").count()).toBe(0)
      await visitor.close()
      // Fault injection is a failed Effect source service; retry uses the real fixture.
      await page.goto(new URL("/e2e/retry", url).href)
      await page.getByRole("button", { name: "Add repo", exact: true }).click()
      const refusal = page.getByRole("alert").filter({ hasText: "GitHub rate limit reached." })
      await refusal.waitFor()
      await browserExpect(refusal).toContainText(new Date(retryAtMs).toUTCString())
      expect(await page.locator(".sh-terminal-host").count()).toBe(0)
      const failedStatus = await (await page.request.get(new URL("/api/repos/e2e/retry/source", url).href)).json()
      expect(failedStatus.state).toBe("failed")
      expect(failedStatus.retryAtMs).toBe(retryAtMs)
      await page.reload()
      await browserExpect(refusal).toBeVisible()
      const resume = page.getByRole("button", { name: "Retry import", exact: true })
      const earlyLaunch = page.waitForResponse(res => new URL(res.url()).pathname === "/api/repos/e2e/retry/add/launch")
      await resume.click()
      expect((await earlyLaunch).status()).toBe(503)
      await browserExpect(refusal).toContainText(new Date(retryAtMs).toUTCString())
      expect(await page.locator(".sh-terminal-host").count()).toBe(0)
      expect(retryAttempts).toBe(1)
      await new Promise(resolve => setTimeout(resolve, Math.max(0, retryAtMs - Date.now())))
      await resume.click()
      await page.locator(".sh-terminal-host").waitFor()
      const retriedStatus = await (await page.request.get(new URL("/api/repos/e2e/retry/source", url).href)).json()
      expect(retriedStatus.state).toBe("ready")
      expect(retriedStatus.requestId).toBe(failedStatus.requestId)
      expect(retryAttempts).toBe(2)
    } finally {
      release()
      await browser.close()
      await vite.close()
      await rm(cacheDir, { recursive: true, force: true })
      await api.close()
    }
  }, 60_000)
})
