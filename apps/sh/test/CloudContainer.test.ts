import { execFileSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Miniflare, Response as WorkerResponse } from "miniflare"
import { expect, it } from "vitest"

// Real Worker, Durable Objects, R2, container, CitC and outbound intercept.
// Only the ChatApi service is substituted, so this never spends real credit.
it.skipIf(process.env.SH_CLOUD_CONTAINER_TEST !== "1")("paid fork reaches the workspace cache and settles on stop", async () => {
  const docker = (args: string[]) => execFileSync("docker", args, { encoding: "utf8" }).trim()
  const image = process.env.SH_TEST_CONTAINER_IMAGE ?? "smithers-sh-pty-test:local"
  const worker = "cloud-test-" + randomUUID()
  const built = await mkdtemp(join(tmpdir(), "sh-cloud-"))
  const secret = randomUUID() + randomUUID()
  const personId = randomUUID()
  const charges: (number | null)[] = []
  let mf: Miniflare | undefined
  let snapshot: string | undefined
  try {
    execFileSync(process.execPath, ["test/workerd/build-terminal-worker.mjs", built], { maxBuffer: 1024 * 1024 })
    const modules = Object.fromEntries(
      await Promise.all(
        (await readdir(built, { recursive: true, withFileTypes: true }))
          .filter((entry) => entry.isFile())
          .map(async (entry) => {
            const rel = join(entry.parentPath, entry.name).slice(built.length + 1).replaceAll("\\", "/")
            return rel.endsWith(".wasm")
              ? ([rel, { type: "wasm" as const, contents: await readFile(join(entry.parentPath, entry.name)) }] as const)
              : ([rel, { type: "esm" as const, contents: await readFile(join(entry.parentPath, entry.name), "utf8") }] as const)
          })
      )
    )
    mf = new Miniflare({
      containerEngine: { localDocker: {
        socketPath: docker(["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"]),
        containerEgressInterceptorImage: "cloudflare/proxy-everything:3cb1195@sha256:0ef6716c52430096900b150d84a3302057d6cd2319dae7987128c85d0733e3c8",
      } },
      workers: [{ config: {
        name: worker, compatibilityDate: "2026-10-01", compatibilityFlags: ["nodejs_compat", "enable_request_signal"],
        manifest: { mainModule: "ShApi.js", modules },
        env: {
          ShHubObject: { type: "durable-object", worker, exportName: "ShHubObject" },
          ShBoxObject: { type: "durable-object", worker, exportName: "ShBoxObject" },
          ShBlobs: { type: "r2", name: "test-blobs" },
          SESSION_SECRET: { type: "text", value: randomUUID() + randomUUID() },
          CLOUD_LEASE_KEY: { type: "text", value: secret },
          CHAT_API: { type: "fetcher", handler: async request => {
            if (new URL(request.url).pathname === "/api/auth/session") {
              return WorkerResponse.json({ signedIn: true, login: "tester", personId })
            }
            if (request.headers.get("x-smithers-lease") !== secret) return new WorkerResponse(null, { status: 403 })
            const body = await request.json() as { used: number | null }
            charges.push(body.used)
            return WorkerResponse.json({ ok: true })
          } },
        },
        exports: {
          ShHubObject: { type: "durable-object", storage: "sqlite" },
          ShBoxObject: { type: "durable-object", storage: "sqlite", container: { images: [{ name: "ShSandboxContainer", image }] } },
        },
      } }],
    })
    const origin = (await mf.ready).origin
    const post = async (path: string, body: object, headers: Record<string, string> = {}) => {
      const res = await fetch(origin + path, { method: "POST", headers: {
        origin, cookie: "chat=session", "content-type": "application/json", ...headers,
      }, body: JSON.stringify(body) })
      const text = await res.text()
      expect(res.ok, path + " " + res.status + " " + text).toBe(true)
      return JSON.parse(text)
    }
    const source = (await post("/api/sandboxes/open", { kind: "empty" })).sandbox
    const session = await post("/api/cloud", {}, {
      "idempotency-key": randomUUID(), "x-smithers-seconds": "900", "x-smithers-hourly-micro-usd": "360000", "x-smithers-source": source.id,
    })
    expect(session.phase).toBe("running")
    expect(charges).toEqual([null])
    const hash = createHash("sha256").update("artifact").digest("hex")
    const path = "/api/sandboxes/" + session.id
    const result = await post(path + "/exec", {
      command: 'url="$SMITHERS_CACHE_URL/cas/' + hash + '"; curl -fsS -X PUT -H "content-type: application/octet-stream" --data-binary artifact "$url" >/dev/null && curl -fsS "$url"',
    })
    expect(result.output).toContain("artifact")
    const stopped = await post(path + "/stop", {})
    const boxes = await mf.getDurableObjectNamespace("ShBoxObject", worker)
    const receipt = await boxes.get(boxes.idFromName(session.id)).fetch("http://sandbox/internal/stop", {
      method: "POST", body: JSON.stringify({ sandboxId: session.id, operationId: stopped.sandbox.stopOperationId }),
    })
    const proof = await receipt.json() as { checkpointKind: string; checkpointId: string }
    if (proof.checkpointKind === "snapshot") snapshot = "workerd-container-snap-" + proof.checkpointId
    expect(stopped.sandbox.status).toBe("stopped")
    await expect.poll(() => charges.length, { timeout: 30000 }).toBe(2)
    expect(charges[1]).toBeGreaterThan(0)
    expect(charges[1]).toBeLessThan(900)
  } finally {
    await mf?.dispose()
    await rm(built, { recursive: true, force: true })
    const containers = docker(["ps", "-a", "--format", "{{.Names}}"]).split("\n").filter(name => name.startsWith("workerd-" + worker + "-"))
    if (containers.length) docker(["rm", "-f", ...containers])
    if (snapshot) docker(["image", "rm", snapshot])
  }
}, 150000)
