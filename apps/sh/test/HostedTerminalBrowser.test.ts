import { execFileSync, spawn } from "node:child_process"
import { once } from "node:events"
import { createHash, randomUUID } from "node:crypto"
import { fileURLToPath } from "node:url"
import { chromium, expect as see, type Locator, type Page } from "@playwright/test"
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Miniflare } from "miniflare"
import { createServer } from "vite"
import { expect, it } from "vitest"
import { canonicalSlug } from "../src/protocol/Repository.ts"
import { verifyMountedFork } from "../e2e/mounted-fork.ts"

async function verifyForkCommits(
  page: Page,
  terminal: Locator,
  command: (line: string) => Promise<void>,
  origin: string,
  slug: string,
  sandboxId: string,
  dropCommitReply: (status: 201 | 400) => Promise<void>,
) {
  // Commit twice through the daemon inside the real mounted fork. No app commit
  // callback is sent between them. The next app read must see both receipts.
  const storageBase = `/api/hub/v1/repos/${slug}`
  const defaultRef = new URL(`${storageBase}/refs/main`, origin).href
  const baseRef = await page.request.get(defaultRef)
  expect(baseRef.status()).toBe(200)
  const baseCommit = (await baseRef.json()).commitId
  const forkMessages = ["native first", "native second"]
  const nativeOids: string[] = []
  for (const [index, message] of forkMessages.entries()) {
    await command(`if printf %s content-${index} > native-${index}.txt; then printf 'write-${index}-%s\\n' saved; else printf 'write-${index}-%s\\n' failed; fi`)
    await see(terminal).toContainText(`write-${index}-saved`)

    const publish = `sfs commit ${slug} -m '${message}' >/tmp/native-commit.json`
    if (index === 0) {
      await command("exec 9<native-0.txt && printf 'open-%s\\n' retained")
      await see(terminal).toContainText("open-retained")
      await dropCommitReply(201)
      await command(`if ${publish}; then printf 'reply-%s\\n' unexpected; else printf 'reply-%s\\n' lost; fi`)
      await see(terminal).toContainText("reply-lost")
      await command("if (printf extra >> native-0.txt) 2>/dev/null; then printf 'append-%s\\n' accepted; else printf 'append-%s\\n' refused; fi")
      await see(terminal).toContainText("append-refused")
      await command("if (printf extra > after-ambiguous.txt) 2>/dev/null; then printf 'create-%s\\n' accepted; else printf 'create-%s\\n' refused; fi")
      await see(terminal).toContainText("create-refused")
    }
    await command(`${publish}; node -p '"receipt-"+${index}+"="+(require("/tmp/native-commit.json").commitId || "refused")'`)
    const receipt = new RegExp(`receipt-${index}=([a-f0-9]{40}|refused)`)
    await see(terminal).toContainText(receipt, { timeout: 15_000 })
    const oid = receipt.exec(await terminal.innerText())![1]!
    expect(oid, `Native commit ${index + 1} must return its immutable Hub receipt`).toMatch(/^[a-f0-9]{40}$/)
    nativeOids.push(oid)
    if (index === 0) {
      await command(`test ! -e after-ambiguous.txt && test "$(cat <&9)" = content-0 && exec 9<&- && printf 'handle-%s\\n' retained`)
      await see(terminal).toContainText("handle-retained")
    }
  }
  const details = await page.request.get(new URL(`/api/sandboxes/${sandboxId}`, origin).href)
  expect(details.status()).toBe(200)
  const projected = (await details.json()).sandbox
  const commits = projected.commits.slice(-2)
  for (const [index, message] of forkMessages.entries()) {
    expect(commits[index]).toMatchObject({ sha: nativeOids[index], message })
  }
  const head = nativeOids[1]!
  expect(projected.headCommit.sha).toBe(head)
  expect(head).not.toBe(baseCommit)
  const nativeTree = await page.request.get(new URL(`${storageBase}/commits/${head}/tree.json`, origin).href)
  expect(nativeTree.status()).toBe(200)
  const treeEntries = (await nativeTree.json()).entries
  for (const index of [0, 1]) {
    const sha256 = createHash("sha256").update(`content-${index}`).digest("hex")
    expect(treeEntries).toContainEqual(expect.objectContaining({ path: `native-${index}.txt`, sha256 }))
  }
  const captured = page.waitForResponse(response => response.request().method() === "POST" && new URL(response.url()).pathname === "/api/changesets")
  await page.locator("input.sh-input").fill("Native shell commits")
  await page.locator(".sh-section:has-text('Changesets') button", { hasText: "+" }).click()
  const changeset = await captured
  expect(changeset.status()).toBe(201)
  const reviewed = (await changeset.json()).changeset
  expect(reviewed.storageSnapshot).toMatchObject({ baseCommitId: baseCommit, headCommitId: head })
  expect(reviewed.commits.slice(-2).map((entry: { sha: string }) => entry.sha)).toEqual(nativeOids)
  await see(page.locator(".sh-cs-card")).toContainText("Native shell commits")
  await see(page.locator(".sh-cs-card")).toContainText("2 commits")
  // Build a Git commit with jj. Keep its metadata outside the mounted tree,
  // then call the image's configured Git hook in the actual mounted worktree.
  await command([
    "printf %s recorded > git-reviewed.txt",
    "mkdir /workspace/review-fixture",
    "cp -R . /workspace/review-fixture/",
    "(cd /workspace/review-fixture",
    "jj git init --colocate .",
    "jj --config 'user.name=Test Author' --config 'user.email=fixture@example.test' commit -m 'Review exact Git tree') >/tmp/fixture-init.log 2>&1",
    "printf 'fixture-%s\\n' committed",
  ].join(" && "))
  await see(terminal).toContainText("fixture-committed", { timeout: 20_000 })
  const gitHook = 'GIT_DIR=/workspace/review-fixture/.git GIT_WORK_TREE="$PWD" /usr/local/share/smithers-hooks/post-commit'
  await dropCommitReply(400)
  await command([
    `printf %s private-draft > only-in-working-tree.txt`,
    `if ${gitHook} >/tmp/hook-out 2>&1; then printf 'hook-%s\\n' unexpected; else printf 'hook-%s\\n' declined; fi`,
  ].join(" && "))
  await see(terminal).toContainText("hook-declined")
  await command("if (printf extra >> only-in-working-tree.txt) 2>/dev/null; then printf 'draft-%s\\n' changed; else printf 'draft-%s\\n' frozen; fi")
  await see(terminal).toContainText("draft-frozen")
  await command(`if ${gitHook} >/tmp/hook-out 2>&1; then printf 'retry-%s\\n' unexpected; else printf 'retry-%s\\n' declined; fi`)
  await see(terminal).toContainText("retry-declined")
  const forkStorage = new URL(`/api/hub/v1/sandboxes/${sandboxId}`, origin).href
  const afterRefusal = await page.request.get(forkStorage)
  expect((await afterRefusal.json()).mounts[0].baseCommitId).toBe(head)
  await dropCommitReply(400)
  await command([
    `test "$(cat only-in-working-tree.txt)" = private-draft`,
    `rm only-in-working-tree.txt`,
    `old_mode=$(stat -c %a native-0.txt)`,
    `chmod 600 native-0.txt`,
    `if ${gitHook} >/tmp/hook-out 2>&1; then printf 'mode-%s\\n' unexpected; else printf 'mode-%s\\n' declined; fi`,
  ].join(" && "))
  await see(terminal).toContainText("mode-declined")
  await command(`if ${gitHook} >/tmp/hook-out 2>&1; then printf 'mode-retry-%s\\n' unexpected; else printf 'mode-retry-%s\\n' declined; fi`)
  await see(terminal).toContainText("mode-retry-declined")
  expect((await (await page.request.get(forkStorage)).json()).mounts[0].baseCommitId).toBe(head)
  await command([
    `test "$(stat -c %a native-0.txt)" = 600`,
    `chmod "$old_mode" native-0.txt`,
    `${gitHook} >/tmp/hook-out 2>&1`,
    `printf 'hook-%s\\n' accepted`,
  ].join(" && "))
  await see(terminal).toContainText("hook-accepted", { timeout: 15_000 })
  const published = (await (await page.request.get(new URL(`/api/sandboxes/${sandboxId}`, origin).href)).json()).sandbox
  expect(published.headCommit.message).toBe("Review exact Git tree")
  expect(published.headCommit.sha).not.toBe(head)
  const gitSnapshot = await page.request.get(new URL(`${storageBase}/commits/${published.headCommit.sha}/tree.json`, origin).href)
  const gitEntries = (await gitSnapshot.json()).entries as { path: string; sha256?: string }[]
  expect(gitEntries).toContainEqual(expect.objectContaining({ path: "git-reviewed.txt", sha256: createHash("sha256").update("recorded").digest("hex") }))
  expect(gitEntries.some(entry => entry.path === "only-in-working-tree.txt")).toBe(false)

  expect((await (await page.request.get(defaultRef)).json()).commitId).toBe(baseCommit)
}

async function verifyContainerLoss(
  page: Page,
  origin: string,
  slug: string,
  boxRequest: (id: string, path: string, body?: object) => Promise<{ status: number; json(): Promise<unknown> }>,
  trackSnapshot: (id: string) => void,
) {
  // Lose the entire writable layer after saving one draft and before saving its next edit.
  const login = await page.request.get(new URL("/auth/github?login=eviction-member&role=user", origin).href, { maxRedirects: 0 })
  expect(login.status()).toBe(302)
  const api = (path: string) => new URL(path, origin).href
  const post = (path: string) => page.request.post(api(path), { data: {} })
  const [owner, name] = slug.toUpperCase().split("/")
  const alias = `${owner}/${name}.git`
  const opened = await page.request.post(api("/api/sandboxes/open"), { data: { kind: "repo", org: owner, repo: name + ".git" } })
  expect(opened.ok()).toBe(true)
  const { sandbox: main } = await opened.json()
  expect(`${main.repo.org}/${main.repo.repo}`).toBe(slug)
  const mainFork = `/api/sandboxes/${main.id}/fork`
  const other = await page.request.post(api("/api/sandboxes/open"), { data: { kind: "empty" } })
  expect(other.status()).toBe(201)
  const otherId = (await other.json()).sandbox.id
  const doomed = await post(mainFork)
  expect(doomed.status()).toBe(201)
  const { sandbox: lost, quota: quotaBeforeLoss } = await doomed.json()
  await page.goto(api(`/${alias}/${lost.id}`))
  const driving = page.locator(".sh-pill.driving")
  const terminal = page.locator(".sh-terminal-host pre")
  await see(driving).toBeVisible({ timeout: 75_000 })
  const durable = randomUUID()
  const unsaved = randomUUID()
  const hash = (value: string) => createHash("sha256").update(value).digest("hex")
  await terminal.click()
  await page.keyboard.type([
    `printf %s ${durable} > eviction.txt`,
    "sfs flush >/dev/null",
    `printf %s ${unsaved} > eviction.txt`,
    `printf %s ${unsaved} > /workspace/local-only`,
    "sha256sum eviction.txt",
  ].join(" && "))
  await page.keyboard.press("Enter")
  await see(terminal).toContainText(hash(unsaved))
  expect(quotaBeforeLoss.activeSandboxes).toBe(quotaBeforeLoss.maxSandboxes)
  expect(await (await post(mainFork)).json()).toMatchObject({ error: "QuotaExceededError", metric: "activeSandboxes" })
  const retained = api(`/api/hub/v1/sandboxes/${lost.id}`)
  const savedDraft = await (await page.request.get(retained)).json()
  expect(savedDraft.mounts).toContainEqual(expect.objectContaining({ repoId: slug }))
  expect(savedDraft.overlay).toContainEqual(expect.objectContaining({ path: "eviction.txt", sha256: hash(durable) }))
  // Keep the shell attached when its provider abruptly removes compute.
  const lostRow = page.locator("li").filter({ has: page.getByRole("button", { name: lost.branch, exact: true }) })
  const stopButton = lostRow.getByTitle("Stop sandbox")
  await see(stopButton).toBeVisible()
  const evicted = await boxRequest(lost.id, "/test/evict")
  expect(evicted.status).toBe(200)
  expect(await evicted.json()).toEqual({ running: false, info: null })
  const stopLost = api(`/api/sandboxes/${lost.id}/stop`)
  const response = page.waitForResponse(request => request.url() === stopLost && request.request().method() === "POST")
  await stopButton.click()
  const handled = await response
  const loss = await handled.json()
  expect(handled.status(), JSON.stringify(loss)).toBe(200)
  expect(loss.sandbox.status).toBe("recovery-required")
  expect(loss.quota.activeSandboxes).toBe(quotaBeforeLoss.activeSandboxes - 1)
  const proof = await boxRequest(lost.id, "/internal/stop", { sandboxId: lost.id, operationId: loss.sandbox.stopOperationId })
  expect(proof.status).toBe(200)
  expect(await proof.json()).toEqual({
    sandboxId: lost.id, operationId: loss.sandbox.stopOperationId, outcome: "compute-absent",
    absenceVerified: true, computeStopped: true, checkpointAvailable: false,
  })
  const retried = await (await page.request.post(stopLost)).json()
  expect(retried.sandbox.stopOperationId).toBe(loss.sandbox.stopOperationId)
  expect(retried.quota.activeSandboxes).toBe(loss.quota.activeSandboxes)
  const recoveryRow = page.locator("li").filter({ hasText: lost.branch })
  await see(recoveryRow).toContainText("Recovery required")
  await recoveryRow.getByRole("button", { name: /Recovery required/ }).click()
  await see(page.getByRole("status")).toHaveText("Recovery required. Only repository changes flushed to Hub can be restored.")
  await page.reload()
  await see(page.getByRole("status")).toHaveText("Recovery required. Only repository changes flushed to Hub can be restored.")
  await see(page.locator(".sh-terminal-host")).toHaveCount(0)
  const afterLoss = await (await page.request.get(retained)).json()
  expect(afterLoss.generation).toBe(savedDraft.generation)
  expect(afterLoss.overlay).toEqual(savedDraft.overlay)
  expect(await (await page.request.get(new URL(`/api/hub/v1/blobs/${hash(durable)}`, origin).href)).text()).toBe(durable)
  const freshFork = await post(mainFork)
  expect(freshFork.status()).toBe(201)
  const { sandbox: replacement } = await freshFork.json()
  // Restore only the saved repository overlay, into a fresh fork on the identical base.
  const target = api(`/api/hub/v1/sandboxes/${replacement.id}`)
  const readTarget = await page.request.get(target)
  expect(readTarget.status()).toBe(200)
  const beforeRestore = await readTarget.json()
  expect(beforeRestore.overlay).toEqual([])
  expect(beforeRestore.mounts).toHaveLength(1)
  expect(afterLoss.mounts).toHaveLength(1)
  expect(beforeRestore.mounts[0]).toMatchObject({
    repoId: slug, baseCommitId: afterLoss.mounts[0].baseCommitId, writable: true,
  })
  expect(beforeRestore.mounts[0].ref).not.toBe(afterLoss.mounts[0].ref)
  const restore = await page.request.put(target + "/overlay", {
    data: { expectedGeneration: beforeRestore.generation, overlay: afterLoss.overlay },
  })
  expect(restore.status()).toBe(200)
  const restored = await restore.json()
  expect(restored.overlay).toEqual(afterLoss.overlay)
  expect(restored.mounts).toEqual(beforeRestore.mounts)
  const stale = await page.request.put(target + "/overlay", {
    data: { expectedGeneration: beforeRestore.generation, overlay: [] },
  })
  expect(stale.status()).toBe(409)
  expect(await stale.json()).toMatchObject({ tag: "HubConflictError", error: expect.stringContaining("sandbox generation conflict") })
  const afterConflict = await page.request.get(target)
  expect(afterConflict.status()).toBe(200)
  expect(await afterConflict.json()).toEqual(restored)
  await page.goto(api(`/${alias}/${replacement.id}`))
  await see(driving).toBeVisible({ timeout: 75_000 })
  await terminal.click()
  await page.keyboard.type("findmnt -n -M /s -o FSTYPE | grep -Eq '^fuse([.]|$)' && test ! -e /workspace/local-only && sha256sum eviction.txt")
  await page.keyboard.press("Enter")
  await see(terminal).toContainText(hash(durable))
  await see(terminal).not.toContainText(hash(unsaved))
  const edited = randomUUID()
  await page.keyboard.type(`printf %s ${edited} > eviction.txt && sfs flush >/dev/null && sha256sum eviction.txt`)
  await page.keyboard.press("Enter")
  await see(terminal).toContainText(hash(edited))
  const updatedTarget = await page.request.get(target)
  expect(updatedTarget.status()).toBe(200)
  expect((await updatedTarget.json()).overlay).toContainEqual(expect.objectContaining({ path: "eviction.txt", sha256: hash(edited) }))
  const unchanged = await page.request.get(retained)
  expect(unchanged.status()).toBe(200)
  expect(await unchanged.json()).toEqual(afterLoss)
  // A provider that lost a start acknowledgment can still materialize compute.
  // Both slots are full again. Stop must keep the slot until the outcome is known.
  expect((await boxRequest(otherId, "/test/defer-next-start")).status).toBe(204)
  const failedStart = await page.request.post(api(`/api/sandboxes/${otherId}/exec`), { data: { command: "true" } })
  expect(failedStart.status()).toBe(503)
  const pending = await post(`/api/sandboxes/${otherId}/stop`)
  expect(pending.status()).toBe(503)
  expect(await pending.json()).toMatchObject({ error: "stop_start_unsettled" })
  expect(await (await post(mainFork)).json()).toMatchObject({ error: "QuotaExceededError", metric: "activeSandboxes" })
  const lateStart = await boxRequest(otherId, "/test/complete-start")
  expect(lateStart.status).toBe(200)
  expect(await lateStart.json()).toEqual({ running: true })
  expect((await boxRequest(otherId, "/test/lose-stopped-observation")).status).toBe(204)
  const uncertainStop = await post(`/api/sandboxes/${otherId}/stop`)
  expect(uncertainStop.status()).toBe(503)
  expect(await uncertainStop.json()).toMatchObject({ error: "stop_observation_failed" })
  const observed = await boxRequest(otherId, "/test/observed-snapshot")
  expect(observed.status).toBe(200)
  const { id: firstSnapshot } = await observed.json() as { id: string }
  expect(firstSnapshot).toMatch(/^[a-f0-9-]{36}$/i)
  trackSnapshot(firstSnapshot)
  expect(await (await post(mainFork)).json()).toMatchObject({ error: "QuotaExceededError", metric: "activeSandboxes" })
  const finished = await post(`/api/sandboxes/${otherId}/stop`)
  expect(finished.status()).toBe(200)
  const { sandbox: checkpointed } = await finished.json()
  expect(checkpointed.status).toBe("stopped")
  const replay = await boxRequest(otherId, "/internal/stop", { sandboxId: otherId, operationId: checkpointed.stopOperationId })
  const checkpoint = await replay.json() as { checkpointKind: string; checkpointId: string }
  expect(checkpoint).toMatchObject({ checkpointKind: "snapshot", checkpointId: firstSnapshot })
  const differentOperation = await boxRequest(otherId, "/internal/stop", { sandboxId: otherId, operationId: randomUUID() })
  expect(differentOperation.status).toBe(409)
  expect(await differentOperation.json()).toMatchObject({ error: "stop_identity_conflict" })
  expect((await post(`/api/sandboxes/${replacement.id}/stop`)).status()).toBe(200)
}

// Exercise the actual Alchemy Worker and both Durable Objects through the browser.
it.skipIf(process.env.SH_CONTAINER_BROWSER_TEST !== "1")(
  "Chromium reattaches to the same hosted PTY and streams before command completion",
  async () => {
    const image = process.env.SH_TEST_CONTAINER_IMAGE ?? "smithers-sh-pty-test:local"
    const docker = (args: string[]) => execFileSync("docker", args, { encoding: "utf8" }).trim()
    docker(["image", "inspect", "--format", "{{.Id}}", image])
    const socketPath = docker(["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"])
    const root = fileURLToPath(new URL("../", import.meta.url))
    const worker = `sh-pty-${randomUUID()}`
    const liveImport = process.env.SH_LIVE_PUBLIC_IMPORT === "1"
    const slug = liveImport ? (process.env.SH_E2E_REPOSITORY ?? "smithersai/hub") : "e2e/terminal"
    const [owner, repo] = slug.split("/")
    expect(canonicalSlug(owner, repo), "Use a canonical public owner/repo").toBe(slug)
    const built = await mkdtemp(join(tmpdir(), "sh-pty-worker-"))
    let mf: Miniflare | undefined
    let vite: Awaited<ReturnType<typeof createServer>> | undefined
    const snapshotImages = new Set<string>()
    const browser = await chromium.launch({ headless: true })
    try {
      execFileSync(process.execPath, [join(root, "test/workerd/build-terminal-worker.mjs"), built], {
        cwd: root,
        maxBuffer: 1024 * 1024,
        timeout: 60_000,
      })
      const modules = Object.fromEntries(
        await Promise.all(
          (await readdir(built, { recursive: true, withFileTypes: true }))
            .filter((entry) => entry.isFile())
            .map(async (entry) => {
              const rel = join(entry.parentPath, entry.name).slice(built.length + 1).replaceAll("\\", "/")
              return rel.endsWith(".wasm")
                ? ([rel, { type: "wasm" as const, contents: await readFile(join(entry.parentPath, entry.name)) }] as const)
                : ([rel, { type: "esm" as const, contents: await readFile(join(entry.parentPath, entry.name), "utf8") }] as const)
            }),
        ),
      )
      const faultModule = "terminal-faults.mjs"
      modules[faultModule] = { type: "esm", contents: await readFile(join(root, "test/workerd", faultModule), "utf8") }
      mf = new Miniflare({
        containerEngine: {
          localDocker: {
            socketPath,
            containerEgressInterceptorImage:
              "cloudflare/proxy-everything:3cb1195@sha256:0ef6716c52430096900b150d84a3302057d6cd2319dae7987128c85d0733e3c8",
          },
        },
        workers: [
          {
            config: {
              name: worker,
              compatibilityDate: "2026-10-01",
              compatibilityFlags: ["nodejs_compat", "enable_request_signal"],
              manifest: { mainModule: faultModule, modules },
              env: {
                ShHubObject: { type: "durable-object", worker, exportName: "ShHubObject" },
                ShBoxObject: { type: "durable-object", worker, exportName: "ShBoxObject" },
                ShBlobs: { type: "r2", name: "test-blobs" },
                SESSION_SECRET: { type: "text", value: randomUUID() + randomUUID() },
                SH_PUBLIC_APPROVED_REPOSITORIES: { type: "text", value: slug },
                SH_REPOSITORY_PROVISIONERS: { type: "text", value: "test-driver" },
                AUTH_DEV_MODE: { type: "text", value: "true" },
              },
              exports: {
                ShHubObject: { type: "durable-object", storage: "sqlite" },
                ShBoxObject: {
                  type: "durable-object",
                  storage: "sqlite",
                  container: { images: [{ name: "ShSandboxContainer", image }] },
                },
              },
            },
          },
        ],
      })
      const hosted = (await mf.ready).href
      vite = await createServer({
        configFile: false,
        root,
        cacheDir: join(built, "vite-cache"),
        logLevel: "error",
        server: {
          port: 0,
          hmr: false,
          proxy: {
            "/api": { target: hosted, ws: true },
            "/auth": { target: hosted },
          },
        },
      })
      await vite.listen()
      const origin = vite.resolvedUrls!.local[0]!
      const cliUpgrades: boolean[] = []
      vite.httpServer!.on("upgrade", (request) => {
        if (request.headers.authorization?.startsWith("Bearer ")) {
          cliUpgrades.push(!new URL(request.url!, origin).searchParams.has("token"))
        }
      })
      const page = await browser.newPage()
      const boxes = await mf.getDurableObjectNamespace("ShBoxObject", worker)
      const stopAndCheckSnapshot = async (sandboxId: string, path: string, expectedHash: string) => {
        const stop = await page.request.post(new URL(`/api/sandboxes/${sandboxId}/stop`, origin).href)
        expect(stop.status()).toBe(200)
        const { sandbox: stopped } = await stop.json()
        expect(stopped.status).toBe("stopped")
        const receipt = await boxes.get(boxes.idFromName(sandboxId)).fetch("http://sandbox/internal/stop", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ sandboxId: sandboxId, operationId: stopped.stopOperationId }),
        })
        expect(receipt.status).toBe(200)
        const proof = await receipt.json() as { checkpointId: string }
        expect(proof).toMatchObject({
          sandboxId: sandboxId,
          operationId: stopped.stopOperationId,
          checkpointKind: "snapshot",
          checkpointId: expect.stringMatching(/^[0-9a-f-]{36}$/i),
          computeStopped: true,
        })
        const snapshotImage = `workerd-container-snap-${proof.checkpointId}`
        snapshotImages.add(snapshotImage)
        expect(docker([
          "run", "--rm", "--network", "none", "--read-only", "--cap-drop", "ALL",
          "--security-opt", "no-new-privileges", "--entrypoint", "/usr/bin/sha256sum",
          snapshotImage, path,
        ])).toBe(`${expectedHash}  ${path}`)
      }
      const login = await page.request.get(
        new URL("/auth/github?login=test-driver&role=maintainer", origin).href,
        {
          maxRedirects: 0,
        },
      )
      expect(login.status()).toBe(302)
      const launches: string[] = []
      page.on("request", (request) => {
        const path = new URL(request.url()).pathname
        if (request.method() === "POST" && path.startsWith(`/api/repos/${slug}/add`)) launches.push(path)
      })
      await page.goto(new URL(`/${slug}`, origin).href)
      const add = page.getByRole("button", { name: "Add repo", exact: true })
      await see(add).toBeVisible()
      await page.reload()
      await see(add).toBeVisible()
      const inventory = await page.request.get(new URL("/api/sandboxes", origin).href)
      expect(inventory.status()).toBe(200)
      expect((await inventory.json()).sandboxes).toEqual([])
      const beforeAdd = await page.request.get(new URL("/api/hub/v1/repos", origin).href)
      expect(beforeAdd.status()).toBe(200)
      expect((await beforeAdd.json()).repos).toEqual([])
      expect(launches).toEqual([])
      let imported: { sourceCommit: string; storageCommit: string } | undefined
      let readmeHash: string | undefined
      if (liveImport) {
        const completed = page.waitForResponse(
          (response) =>
            response.request().method() === "POST" &&
            new URL(response.url()).pathname === `/api/repos/${slug}/add/launch`,
          { timeout: 90_000 },
        )
        await add.click()
        const launched = await completed
        expect(launched.status()).toBe(200)
        const result = await launched.json()
        expect(result).toMatchObject({
          state: "ready",
          sourceCommitOid: expect.stringMatching(/^[0-9a-f]{40}$/),
        })
        const { sourceCommitOid } = result
        const source = await fetch(`https://raw.githubusercontent.com/${slug}/${sourceCommitOid}/README.md`)
        expect(source.status).toBe(200)
        readmeHash = createHash("sha256")
          .update(new Uint8Array(await source.arrayBuffer()))
          .digest("hex")
        const storage = `/api/hub/v1/repos/${slug}`
        const repository = await page.request.get(new URL("/api/hub/v1/repos", origin).href)
        const { repos } = await repository.json()
        const installed = repos.find((repo: { id: string }) => repo.id === slug)
        expect(installed).toBeDefined()
        const ref = await page.request.get(new URL(`${storage}/refs/${installed.defaultBranch}`, origin).href)
        expect(ref.status()).toBe(200)
        const { commitId } = await ref.json()
        imported = { sourceCommit: sourceCommitOid, storageCommit: commitId }
        const tree = await page.request.get(new URL(`${storage}/commits/${commitId}/tree.json`, origin).href)
        expect(tree.status()).toBe(200)
        const { entries } = await tree.json()
        expect(entries).toContainEqual(expect.objectContaining({ path: "README.md", sha256: readmeHash }))
        const blob = await page.request.get(new URL(`/api/hub/v1/blobs/${readmeHash}`, origin).href)
        expect(blob.status()).toBe(200)
        expect(
          createHash("sha256")
            .update(await blob.body())
            .digest("hex"),
        ).toBe(readmeHash)
      } else {
        // The offline transport test uses the real Hub provisioning endpoint.
        const provision = await page.request.post(new URL("/api/hub/v1/repos", origin).href, {
          data: { org: "e2e", name: "terminal", visibility: "public" },
        })
        expect(provision.status()).toBe(201)
        await page.reload()
      }
      const driving = page.locator(".sh-pill.driving")
      await see(driving).toBeVisible({ timeout: 45_000 })
      const terminal = page.locator(".sh-terminal-host pre")
      const command = async (line: string) => {
        await terminal.click()
        await page.keyboard.type(line)
        await page.keyboard.press("Enter")
      }
      await command('printf "mount=%s\\n" "$PWD"')
      await see(terminal).toContainText(`mount=/s/${slug}`)
      if (readmeHash) {
        await command("sha256sum README.md")
        await see(terminal).toContainText(`${readmeHash}  README.md`)
      }
      await command(
        "if (printf test > main-overlay-proof) 2>/dev/null; then echo unexpected-write; else printf 'main-%s\\n' protected; fi",
      )
      await see(terminal).toContainText("main-protected")
      // API-only forks have no guest or draft filesystem. Stop must release
      // quota without attaching/waking a container, including repeated usage.
      for (let index = 0; index < 2; index++) {
        const created = await page.request.post(new URL(`/api/sandboxes/main-${slug.replace("/", "-")}/fork`, origin).href, { data: {} })
        expect(created.status()).toBe(201)
        const untouched = await created.json()
        const stop = await page.request.post(new URL(`/api/sandboxes/${untouched.sandbox.id}/stop`, origin).href)
        expect(stop.status()).toBe(200)
        const finished = await stop.json()
        expect(finished.sandbox.status).toBe("stopped")
        const proof = await boxes.get(boxes.idFromName(untouched.sandbox.id)).fetch("http://sandbox/internal/stop", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ sandboxId: untouched.sandbox.id, operationId: finished.sandbox.stopOperationId }),
        })
        expect(proof.status).toBe(200)
        expect(await proof.json()).toMatchObject({ sandboxId: untouched.sandbox.id, checkpointKind: "pristine", computeStopped: true })
        expect(finished.quota.activeSandboxes).toBe(untouched.quota.activeSandboxes - 1)
        const repeated = await page.request.post(new URL(`/api/sandboxes/${untouched.sandbox.id}/stop`, origin).href)
        expect(repeated.status()).toBe(200)
        expect((await repeated.json()).sandbox.stopOperationId).toBe(finished.sandbox.stopOperationId)
      }
      const forked = page.waitForResponse(
        (response) =>
          response.request().method() === "POST" && new URL(response.url()).pathname.endsWith("/fork"),
      )
      await page.getByRole("button", { name: "Fork", exact: true }).click()
      const fork = await (await forked).json()
      await see(page).toHaveURL(new URL(`/${slug}/${fork.sandbox.id}`, origin).href)
      await see(driving).toBeVisible({ timeout: 75_000 })
      const forkUrl = new URL(`/${slug}/${fork.sandbox.id}`, origin).href
      const execUrl = new URL(`/api/sandboxes/${fork.sandbox.id}/exec`, origin).href
      let verifySource: (() => Promise<void>) | undefined
      if (imported) {
        const { sourceCommit, storageCommit } = imported
        const upstream = await fetch(`https://api.github.com/repos/${slug}/git/trees/${sourceCommit}?recursive=1`)
        expect(upstream.status).toBe(200)
        const manifest = await upstream.json() as {
          truncated: boolean
          tree: Array<{ path: string; type: string; mode: string; sha: string }>
        }
        expect(manifest.truncated).toBe(false)
        expect(manifest.tree.length).toBeGreaterThan(0)
        const expected = manifest.tree.map(({ path, type, mode, sha }) =>
          type === "tree" ? { path, mode } : { path, mode, sha })
        const byPath = (a: { path: string }, b: { path: string }) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0
        expected.sort(byPath)
        const scan = await readFile(join(root, "test/workerd/mounted-git-entries.mjs"), "utf8")
        verifySource = async () => {
          const snapshot = await page.request.get(new URL(`/api/hub/v1/sandboxes/${fork.sandbox.id}`, origin).href)
          expect(snapshot.status()).toBe(200)
          expect((await snapshot.json()).mounts).toContainEqual(expect.objectContaining({ repoId: slug, baseCommitId: storageCommit }))
          const response = await page.request.post(execUrl, {
            data: { command: `cd '/s/${slug}' && node --input-type=module <<'SMITHERS_SCAN'
${scan}
SMITHERS_SCAN` },
          })
          expect(response.status()).toBe(200)
          const result = await response.json()
          expect(result.exitCode).toBe(0)
          expect(JSON.parse(result.output).sort(byPath)).toEqual(expected)
        }
      }
      await verifySource?.()
      const forkSocket = page.waitForEvent("websocket", {
        predicate: socket => new URL(socket.url()).pathname === `/api/sandboxes/${fork.sandbox.id}/ws`,
      })
      await page.reload()
      await forkSocket
      await see(page).toHaveURL(forkUrl)
      await see(driving).toBeVisible({ timeout: 75_000 })
      await verifySource?.()
      await verifyMountedFork(page.request, execUrl, slug)
      const draft = "worker-terminal-checkout"
      await command(
        `printf %s ${draft} > browser-proof.txt && sfs flush --ctl http://127.0.0.1:7781 >/dev/null && printf 'draft-%s\\n' durable`,
      )
      await see(terminal).toContainText("draft-durable", { timeout: 30_000 })
      const draftHash = createHash("sha256").update(draft).digest("hex")
      const sandboxRecord = await page.request.get(
        new URL(`/api/hub/v1/sandboxes/${fork.sandbox.id}`, origin).href,
      )
      expect(sandboxRecord.status()).toBe(200)
      expect((await sandboxRecord.json()).overlay).toContainEqual(
        expect.objectContaining({
          repoId: slug,
          path: "browser-proof.txt",
          sha256: draftHash,
        }),
      )
      const saved = await page.request.get(new URL(`/api/hub/v1/blobs/${draftHash}`, origin).href)
      expect(saved.status()).toBe(200)
      expect(await saved.text()).toBe(draft)
      const hubs = await mf.getDurableObjectNamespace("ShHubObject", worker)
      await verifyForkCommits(page, terminal, command, origin, slug, fork.sandbox.id, async (status) => {
        const armed = await hubs.get(hubs.idFromName("hub")).fetch("http://hub/test/drop-next-commit-reply", { method: "POST", body: String(status) })
        expect(armed.status).toBe(204)
      })
      const lastDraft = randomUUID()
      const lastHash = createHash("sha256").update(lastDraft).digest("hex")
      await command(`printf %s ${lastDraft} > before-stop.txt && printf %s ${lastDraft} > /workspace/fork-proof && sha256sum before-stop.txt`)
      await see(terminal).toContainText(lastHash)
      const forkRecord = new URL(`/api/hub/v1/sandboxes/${fork.sandbox.id}`, origin).href
      const beforeStop = await (await page.request.get(forkRecord)).json()
      expect(beforeStop.overlay).not.toContainEqual(expect.objectContaining({ path: "before-stop.txt" }))
      await stopAndCheckSnapshot(fork.sandbox.id, "/workspace/fork-proof", lastHash)
      const afterStop = await (await page.request.get(forkRecord)).json()
      expect(afterStop.generation).toBeGreaterThan(beforeStop.generation)
      expect(afterStop.overlay).toContainEqual(expect.objectContaining({ repoId: slug, path: "before-stop.txt", sha256: lastHash }))
      const restoredDraft = await page.request.get(new URL(`/api/hub/v1/blobs/${lastHash}`, origin).href)
      expect(restoredDraft.status()).toBe(200)
      expect(await restoredDraft.text()).toBe(lastDraft)
      await page.goto(new URL(`/${slug}`, origin).href)
      await see(driving).toBeVisible({ timeout: 75_000 })

      await command(
        'cd /tmp && export proof=persist; test -t 0 && printf "retained=%s:%s:P%s\\n" "$proof" "$PWD" "$$"',
      )
      await see(terminal).toContainText(/retained=persist:\/tmp:P\d+/)
      const pid = /retained=persist:\/tmp:P(\d+)/.exec(await terminal.innerText())![1]
      await command('printf "live-%s\\n" stream; sleep 20')
      await see(terminal).toContainText("live-stream", { timeout: 5_000 })
      await page.keyboard.press("Control+c")
      await command('printf "interrupt-%s\\n" ok')
      await see(terminal).toContainText("interrupt-ok", { timeout: 5_000 })
      await page.reload()
      await see(driving).toBeVisible()
      await see(terminal).toContainText(`retained=persist:/tmp:P${pid}`)
      await command('printf "after=%s:%s:P%s\\n" "$proof" "$PWD" "$$"')
      await see(terminal).toContainText(`after=persist:/tmp:P${pid}`)
      const viewer = await browser.newPage()
      await viewer.goto(
        new URL(`/auth/github?login=guest&role=user&returnTo=${encodeURIComponent(`/${slug}`)}`, origin).href,
      )
      const viewerTerminal = viewer.locator(".sh-terminal-host pre")
      await see(viewerTerminal).toContainText(`after=persist:/tmp:P${pid}`)
      await see(viewer.getByRole("button", { name: "Drive", exact: true })).toHaveCount(0)
      const viewerSession = (await viewer.context().cookies()).find((cookie) => cookie.name === "smithers_sh_session")
      if (!viewerSession) throw new Error("Local viewer session missing")
      const cli = spawn(process.execPath, [
        "--import=vibelang/register", "src/cli/main.ts", "attach", "--repo", slug, "--url", origin.replace(/\/$/, ""),
      ], {
        cwd: root,
        env: { ...process.env, SMITHERS_TOKEN: viewerSession.value },
        stdio: ["ignore", "pipe", "ignore"],
      })
      let cliScreen = ""
      cli.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        cliScreen = (cliScreen + chunk).slice(-65_536)
      })
      try {
        await see.poll(() => cliScreen.includes(`after=persist:/tmp:P${pid}`), { timeout: 15_000 }).toBe(true)
        await command('printf "cli-%s\\n" attached')
        await see.poll(() => cliScreen.includes("cli-attached")).toBe(true)
        expect(cliUpgrades).toEqual([true])
      } finally {
        cli.kill()
      }
      await viewerTerminal.pressSequentially("touch /tmp/read-only-viewer-wrote")
      await viewerTerminal.press("Enter")
      await command('test ! -e /tmp/read-only-viewer-wrote && printf "viewer-%s\\n" restricted')
      await see(viewerTerminal).toContainText("viewer-restricted")
      await viewer.close()
      const observer = await browser.newPage({ viewport: { width: 820, height: 640 } })
      await observer.goto(
        new URL(
          `/auth/github?login=second&role=maintainer&returnTo=${encodeURIComponent(`/${slug}`)}`,
          origin,
        ).href,
      )
      const observerTerminal = observer.locator(".sh-terminal-host pre")
      await see(observer.locator(".sh-pill.viewing")).toBeVisible()
      await see(observerTerminal).toContainText(`after=persist:/tmp:P${pid}`)
      await observerTerminal.pressSequentially("touch /tmp/observer-wrote")
      await observerTerminal.press("Enter")
      await command('test ! -e /tmp/observer-wrote && printf "observer-%s\\n" blocked')
      await see(observerTerminal).toContainText("observer-blocked")
      await observer.getByRole("button", { name: "Drive", exact: true }).click()
      await see(observer.locator(".sh-pill.driving")).toBeVisible()
      await see(page.locator(".sh-pill.viewing")).toBeVisible()
      await command("touch /tmp/retired-driver-wrote")
      await observerTerminal.pressSequentially(
        'test ! -e /tmp/retired-driver-wrote && printf "handoff=%s:P%s\\n" "$proof" "$$"',
      )
      await observerTerminal.press("Enter")
      await see(terminal).toContainText(`handoff=persist:P${pid}`)
      await observerTerminal.pressSequentially("exit")
      await observerTerminal.press("Enter")
      const exitNotice = "Shell exited. Press Enter to start a new shell."
      await see(observerTerminal).toContainText(exitNotice)
      await page.reload()
      await see(terminal).toContainText(exitNotice)
      await see(page.locator(".sh-pill.viewing")).toBeVisible()
      await terminal.press("Enter")
      await see(observerTerminal).toContainText(exitNotice)
      await observerTerminal.press("Enter")
      await observerTerminal.pressSequentially('printf "new-shell=P%s\\n" "$$"')
      await observerTerminal.press("Enter")
      await see(terminal).toContainText(/new-shell=P\d+/)
      expect(/new-shell=P(\d+)/.exec(await terminal.innerText())![1]).not.toBe(pid)
      await observer.close()

      const member = await browser.newPage()
      try {
        await verifyContainerLoss(member, origin, slug, (id, path, body) =>
          boxes.get(boxes.idFromName(id)).fetch("http://sandbox" + path, {
            method: "POST",
            ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
          }),
          id => snapshotImages.add(`workerd-container-snap-${id}`),
        )
      } finally {
        await member.close()
      }

      // Write through the live terminal, then recover those bytes independently
      // from the provider checkpoint created by the sidebar's Stop operation.
      const scratch = await page.request.post(new URL("/api/sandboxes/open", origin).href, {
        data: { kind: "empty" },
      })
      expect(scratch.status()).toBe(201)
      const { sandbox: empty } = await scratch.json()
      await page.goto(new URL(`/app/${empty.id}`, origin).href)
      await see(driving).toBeVisible({ timeout: 75_000 })
      const scratchMarker = randomUUID()
      const scratchHash = createHash("sha256").update(scratchMarker).digest("hex")
      await command(`printf %s ${scratchMarker} > /workspace/scratch-proof && sha256sum /workspace/scratch-proof`)
      await see(terminal).toContainText(scratchHash)
      await stopAndCheckSnapshot(empty.id, "/workspace/scratch-proof", scratchHash)
      await see(driving).toHaveCount(0)
      const stoppedSession = await mf.dispatchFetch(`http://fixture/api/sandboxes/${empty.id}/ws`, {
        headers: {
          upgrade: "websocket",
          cookie: (await page.context().cookies()).map((c) => `${c.name}=${c.value}`).join("; "),
        },
      })
      expect(stoppedSession.status).toBe(409)
      const ownerSession = (await page.context().cookies()).find((cookie) => cookie.name === "smithers_sh_session")
      if (!ownerSession) throw new Error("Local owner session missing")
      const stoppedCli = spawn(process.execPath, [
        "--import=vibelang/register", "src/cli/main.ts", "attach", "--sandbox", empty.id, "--url", origin,
      ], {
        cwd: root, env: { ...process.env, SMITHERS_TOKEN: ownerSession.value },
        stdio: "ignore", signal: AbortSignal.timeout(15_000),
      })
      expect((await once(stoppedCli, "exit"))[0]).toBe(1)
    } finally {
      await browser.close()
      await vite?.close()
      await mf?.dispose()
      await rm(built, { recursive: true, force: true })
      // Miniflare leaves its per-object containers running after dispose.
      const owned = docker(["ps", "-a", "--format", "{{.Names}}"])
        .split("\n")
        .filter((n) => n.startsWith(`workerd-${worker}-`))
      if (owned.length) docker(["rm", "-f", ...owned])
      for (const image of snapshotImages) docker(["image", "rm", image])
    }
  },
  180_000,
)
