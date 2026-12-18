/**
 * Platform-agnostic HTTP Gateway for Layer 1 (`@smithers/hub`).
 *
 * Security model (fail-closed by default):
 * - When `authSecret` is configured (production), requests MUST carry a valid signed
 *   `Authorization: Bearer sh1.<payload>.<hmac>` token OR a pre-verified smithers.sh
 *   GitHub App session principal (`verifiedActor`). Raw `x-smithers-actor` is ignored.
 * - Supports both `/v1/*` (direct Cloudflare Container loopback on `169.254.1.1:80`)
 *   and `/api/hub/v1/*` (public `https://smithers.sh` gateway).
 */
import { Clock, Effect } from "effect"
import { verifyAuthToken } from "./Auth.ts"
import { HubAuthError, HubInvalidInputError, type HubError, HubPermissionError, HubStorageError } from "./Errors.ts"
import { sha256Hex } from "./GitFormat.ts"
import { type DeltaEntry, Hub } from "./Hub.ts"
import type { OverlayEntryRecord, SandboxMountRecord } from "./MetadataStore.ts"

export interface HubHttpOptions {
  readonly authSecret?: string
  readonly allowUnsignedDevActor?: boolean
  readonly maxBodyBytes?: number
  /** Pre-verified smithers.sh principal (from GitHub App cookie / session) when no `sh1.` bearer is sent. */
  readonly verifiedActor?: string
  /** Storage backend label reported on `/v1/health`. */
  readonly storageBackend?: string
}

const DEFAULT_MAX_HTTP_BODY_BYTES = 16 * 1024 * 1024

function readBoundedBodyBytes(
  request: Request,
  maxBytes: number,
  operation: string,
): Effect.Effect<Uint8Array, HubStorageError> {
  return Effect.tryPromise({
    try: async () => {
      const cl = request.headers.get("content-length")
      if (cl !== null) {
        const parsed = Number.parseInt(cl, 10)
        if (Number.isFinite(parsed) && parsed > maxBytes) {
          throw new Error(`PAYLOAD_TOO_LARGE:${parsed}:${maxBytes}`)
        }
      }
      if (!request.body) {
        const buf = new Uint8Array(await request.arrayBuffer())
        if (buf.byteLength > maxBytes) {
          throw new Error(`PAYLOAD_TOO_LARGE:${buf.byteLength}:${maxBytes}`)
        }
        return buf
      }
      const reader = request.body.getReader()
      const chunks: Array<Uint8Array> = []
      let total = 0
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          if (value) {
            total += value.byteLength
            if (total > maxBytes) {
              await reader.cancel()
              throw new Error(`PAYLOAD_TOO_LARGE:${total}:${maxBytes}`)
            }
            chunks.push(value)
          }
        }
      } finally {
        reader.releaseLock()
      }
      if (chunks.length === 1) return chunks[0]!
      const out = new Uint8Array(total)
      let off = 0
      for (const chunk of chunks) {
        out.set(chunk, off)
        off += chunk.byteLength
      }
      return out
    },
    catch: (cause) => new HubStorageError({ operation, message: String(cause), cause }),
  })
}

export interface AuthenticatedPrincipal {
  readonly actor: string
  readonly sandbox?: string
  readonly allowedRepos?: ReadonlyArray<string>
}

export function errorToStatus(e: HubError): number {
  switch (e._tag) {
    case "HubNotFoundError":
      return 404
    case "HubPermissionError":
      return 403
    case "HubAuthError":
      return 401
    case "HubConflictError":
      return 409
    case "HubCorruptionError":
      return 500
    case "HubStorageError":
      return e.message.includes("PAYLOAD_TOO_LARGE:") ? 413 : 400
    case "HubInvalidInputError":
      return 400
  }
}

function encodeBatchResponse(
  items: ReadonlyArray<{ readonly sha256: string; readonly bytes: Uint8Array }>,
): Uint8Array {
  // Binary batch wire format: "BCH1" + u32 count + repeated (64-byte hex + u32 len + raw bytes)
  let total = 8
  for (const item of items) {
    total += 64 + 4 + item.bytes.byteLength
  }
  const out = new Uint8Array(total)
  const view = new DataView(out.buffer)
  out[0] = 0x42 // B
  out[1] = 0x43 // C
  out[2] = 0x48 // H
  out[3] = 0x31 // 1
  view.setUint32(4, items.length, true)
  const enc = new TextEncoder()
  let off = 8
  for (const item of items) {
    out.set(enc.encode(item.sha256.toLowerCase()), off)
    off += 64
    view.setUint32(off, item.bytes.byteLength, true)
    off += 4
    out.set(item.bytes, off)
    off += item.bytes.byteLength
  }
  return out
}

export function authenticateHubRequest(
  request: Request,
  options: HubHttpOptions,
  nowMs: number,
  targetRepo?: string,
): Effect.Effect<AuthenticatedPrincipal, HubAuthError> {
  const authHeader = request.headers.get("authorization")
  if (options.authSecret !== undefined) {
    if (authHeader !== null && authHeader.startsWith("Bearer sh1.")) {
      const token = authHeader.slice("Bearer ".length).trim()
      const verified = verifyAuthToken(options.authSecret, token, nowMs)
      if (!verified.ok) {
        return Effect.fail(
          new HubAuthError({
            reason: verified.reason,
            message: `authentication failed: ${verified.reason}`,
          }),
        )
      }
      if (
        targetRepo !== undefined &&
        verified.payload.repos !== undefined &&
        !verified.payload.repos.includes(targetRepo)
      ) {
        return Effect.fail(
          new HubAuthError({
            reason: "scope_denied",
            message: `token not scoped for ${targetRepo}`,
          }),
        )
      }
      return Effect.succeed({
        actor: verified.payload.actor,
        ...(verified.payload.sandbox !== undefined ? { sandbox: verified.payload.sandbox } : {}),
        ...(verified.payload.repos !== undefined ? { allowedRepos: verified.payload.repos } : {}),
      })
    }
    if (options.verifiedActor !== undefined && options.verifiedActor.length > 0) {
      return Effect.succeed({ actor: options.verifiedActor })
    }
    return Effect.fail(
      new HubAuthError({ reason: "missing", message: "missing Bearer authorization token" }),
    )
  }

  if (options.verifiedActor !== undefined && options.verifiedActor.length > 0) {
    return Effect.succeed({ actor: options.verifiedActor })
  }

  if (options.allowUnsignedDevActor === true) {
    const actor = request.headers.get("x-smithers-actor") ?? "anonymous"
    return Effect.succeed({ actor })
  }

  return Effect.fail(
    new HubAuthError({ reason: "missing", message: "hub auth not configured (fail-closed)" }),
  )
}

export function handleHubRequest(
  request: Request,
  options: HubHttpOptions = {},
): Effect.Effect<Response, never, Hub> {
  return Effect.gen(function* () {
    const hub = yield* Hub
    const url = new URL(request.url)
    let rawSegs: Array<string>
    try {
      rawSegs = url.pathname
        .split("/")
        .filter((s) => s.length > 0)
        .map(decodeURIComponent)
    } catch {
      return Response.json({ error: "invalid URL encoding" }, { status: 400 })
    }
    const segments =
      rawSegs[0] === "api" && rawSegs[1] === "hub" ? rawSegs.slice(2) : rawSegs
    const method = request.method.toUpperCase()
    const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_HTTP_BODY_BYTES

    const contentLengthHeader = request.headers.get("content-length")
    if (contentLengthHeader !== null) {
      const declaredLen = Number.parseInt(contentLengthHeader, 10)
      if (Number.isFinite(declaredLen) && declaredLen > maxBodyBytes) {
        return Response.json({ error: "payload too large" }, { status: 413 })
      }
    }

    // Public health endpoint (no secrets or user data)
    if (method === "GET" && segments[0] === "v1" && segments[1] === "health") {
      return Response.json({
        ok: true,
        service: "smithers-hub",
        storage: options.storageBackend ?? "memory",
      })
    }

    // Public package store reads (pnpm / bun content-addressed stores)
    if (
      method === "GET" &&
      segments[0] === "v1" &&
      segments[1] === "stores" &&
      segments[4] === "tree.sfs1" &&
      segments.length === 5
    ) {
      const manager = segments[2] as "pnpm" | "bun"
      const key = segments[3]!
      const isMutableAlias = key === "latest" || /^(linux|darwin|win32)-[a-z0-9_]+$/.test(key)
      return yield* hub.getPackageStoreSfs1(manager, key).pipe(
        Effect.map((b) => {
          const etag = `"${sha256Hex(b)}"`
          return new Response(new Uint8Array(b), {
            status: 200,
            headers: {
              "content-type": "application/octet-stream",
              etag,
              "cache-control": isMutableAlias
                ? "public, no-cache"
                : "public, max-age=31536000, immutable",
            },
          })
        }),
        Effect.catch((e) =>
          Effect.succeed(
            Response.json({ error: e.message, tag: e._tag }, { status: errorToStatus(e) }),
          ),
        ),
      )
    }

    const nowMs = yield* Clock.currentTimeMillis
    const maybeRepo =
      segments[0] === "v1" && segments[1] === "repos" && segments.length >= 4
        ? `${segments[2]}/${segments[3]}`
        : undefined

    const dispatch = Effect.gen(function* () {
      const principal = yield* authenticateHubRequest(request, options, nowMs, maybeRepo)
      const actor = principal.actor
      const allowedRepos = principal.allowedRepos
      const sandboxScope = principal.sandbox
      const delegated = sandboxScope === undefined ? undefined : yield* hub.getSandbox(actor, sandboxScope, allowedRepos)
      const denyScope = () => new HubPermissionError({ actor, repo: "sandbox", action: "read", message: "Outside sandbox delegation." })
      if (delegated) {
        const ownSandbox = segments[0] === "v1" && segments[1] === "sandboxes" && segments[2] === sandboxScope
        const blob = segments[0] === "v1" && segments[1] === "blobs" && segments.length === 3 &&
          (method === "GET" || method === "PUT" || (method === "POST" && segments[2] === "batch"))
        const list = method === "GET" && segments[0] === "v1" && segments[1] === "repos" && segments.length === 2
        const forkCommit = method === "POST" && maybeRepo !== undefined && segments[4] === "commits" && (segments.length === 5 || (segments.length === 6 && segments[5] === "verified-tree"))
        const repoRead = method === "GET" && maybeRepo !== undefined && delegated.mounts.some((mount) =>
          mount.repoId === maybeRepo && (segments[4] === "refs"
            ? segments.slice(5).join("/") === mount.ref
            : segments[4] === "commits" && (segments[5] === mount.baseCommitId || Object.values(delegated.commitReceipts ?? {}).includes(segments[5]!))))
        if (!forkCommit && !blob && !list && !repoRead && !(ownSandbox &&
            ((method === "GET" && segments.length === 3) ||
             (method === "PUT" && segments.length === 4 && segments[3] === "overlay")))) return yield* Effect.fail(denyScope())
      }

      // GET /v1/repos
      if (method === "GET" && segments[0] === "v1" && segments[1] === "repos" && segments.length === 2) {
        const repos = yield* hub.listRepos(actor, allowedRepos)
        return Response.json({ repos }, { headers: { "cache-control": "private, no-store" } })
      }

      // POST /v1/repos (create a new virtual monorepo)
      if (method === "POST" && segments[0] === "v1" && segments[1] === "repos" && segments.length === 2) {
        const body = yield* Effect.tryPromise({
          try: () =>
            request.json() as Promise<{
              readonly org: string
              readonly name: string
              readonly visibility?: "public" | "private"
              readonly defaultBranch?: string
            }>,
          catch: (cause) =>
            new HubStorageError({ operation: "http.createRepo.json", message: String(cause), cause }),
        })
        const created = yield* hub.createRepo({
          actor,
          org: body.org,
          name: body.name,
          ...(body.visibility !== undefined ? { visibility: body.visibility } : {}),
          ...(body.defaultBranch !== undefined ? { defaultBranch: body.defaultBranch } : {}),
        })
        return Response.json(created, {
          status: 201,
          headers: { "cache-control": "private, no-store" },
        })
      }

      // GET /v1/repos/:org/:repo/refs/:ref...
      if (
        method === "GET" &&
        segments[0] === "v1" &&
        segments[1] === "repos" &&
        segments[4] === "refs" &&
        segments.length >= 6
      ) {
        const repoId = `${segments[2]}/${segments[3]}`
        const ref = segments.slice(5).join("/")
        const mount = delegated?.mounts.find((entry) => entry.repoId === repoId && entry.ref === ref)
        const resolved = mount
          ? { repoId, ref, commitId: mount.baseCommitId, role: "viewer" as const, writable: mount.writable }
          : yield* hub.resolveRef(actor, repoId, ref)
        return Response.json(resolved, { headers: { "cache-control": "private, no-store" } })
      }

      // GET /v1/repos/:org/:repo/commits/:commitId/tree.sfs1
      if (
        method === "GET" &&
        segments[0] === "v1" &&
        segments[1] === "repos" &&
        segments[4] === "commits" &&
        segments[6] === "tree.sfs1" &&
        segments.length === 7
      ) {
        const repoId = `${segments[2]}/${segments[3]}`
        const commitId = segments[5]!
        const bytes = yield* hub.getTreeSfs1(actor, repoId, commitId)
        return new Response(new Uint8Array(bytes), {
          status: 200,
          headers: {
            "content-type": "application/octet-stream",
            "cache-control": "private, no-store",
          },
        })
      }

      // GET /v1/repos/:org/:repo/commits/:commitId/tree.json
      if (
        method === "GET" &&
        segments[0] === "v1" &&
        segments[1] === "repos" &&
        segments[4] === "commits" &&
        segments[6] === "tree.json" &&
        segments.length === 7
      ) {
        const repoId = `${segments[2]}/${segments[3]}`
        const commitId = segments[5]!
        const entries = yield* hub.getTree(actor, repoId, commitId)
        return Response.json({ entries }, { headers: { "cache-control": "private, no-store" } })
      }

      // GET /v1/repos/:org/:repo/commits/:commitId
      if (
        method === "GET" &&
        segments[0] === "v1" &&
        segments[1] === "repos" &&
        segments[4] === "commits" &&
        segments.length === 6
      ) {
        const repoId = `${segments[2]}/${segments[3]}`
        const commitId = segments[5]!
        const rec = yield* hub.getCommit(actor, repoId, commitId)
        return Response.json(rec, { headers: { "cache-control": "private, no-store" } })
      }

      // POST /v1/repos/:org/:repo/commits
      if (
        method === "POST" &&
        segments[0] === "v1" &&
        segments[1] === "repos" &&
        segments[4] === "commits" &&
        (segments.length === 5 || (segments.length === 6 && segments[5] === "verified-tree"))
      ) {
        const repoId = `${segments[2]}/${segments[3]}`
        const body = yield* Effect.tryPromise({
          try: () =>
            request.json() as Promise<{
              readonly baseCommitId?: string
              readonly expectedHeadCommitId?: string
              readonly expectedGeneration?: number
              readonly expectedGitTreeOid?: string
              readonly targetRef: string
              readonly message: string
              readonly delta: ReadonlyArray<DeltaEntry>
            }>,
          catch: (cause) =>
            new HubStorageError({ operation: "http.commit.json", message: String(cause), cause }),
        })
        if (segments[5] === "verified-tree" && (typeof body.expectedGitTreeOid !== "string" || !/^[0-9a-f]{40}$/.test(body.expectedGitTreeOid))) return yield* Effect.fail(new HubInvalidInputError({ field: "expectedGitTreeOid", message: "Verified commit requires a canonical Git tree OID." }))
        const commitRec = yield* hub.commit({
          actor,
          ...(sandboxScope !== undefined ? { sandboxScope } : {}),
          repoId,
          ...(body.baseCommitId !== undefined ? { baseCommitId: body.baseCommitId } : {}),
          ...(body.expectedHeadCommitId !== undefined
            ? { expectedHeadCommitId: body.expectedHeadCommitId }
            : {}),
          ...(body.expectedGeneration !== undefined ? { expectedGeneration: body.expectedGeneration } : {}),
          ...(body.expectedGitTreeOid !== undefined ? { expectedGitTreeOid: body.expectedGitTreeOid } : {}),
          targetRef: body.targetRef,
          message: body.message,
          delta: body.delta,
          ...(allowedRepos !== undefined ? { allowedRepos } : {}),
        })
        return Response.json(commitRec, {
          status: 201,
          headers: { "cache-control": "private, no-store" },
        })
      }

      // POST /v1/repos/:org/:repo/stacks
      if (
        method === "POST" &&
        segments[0] === "v1" &&
        segments[1] === "repos" &&
        segments[4] === "stacks" &&
        segments.length === 5
      ) {
        const repoId = `${segments[2]}/${segments[3]}`
        const body = yield* Effect.tryPromise({
          try: async () => {
            const t = await request.text()
            return t.length > 0 ? (JSON.parse(t) as { baseRef?: string; name?: string }) : {}
          },
          catch: (cause) =>
            new HubStorageError({
              operation: "http.createStack.json",
              message: String(cause),
              cause,
            }),
        })
        const stack = yield* hub.createStack({
          actor,
          repoId,
          ...(body.baseRef !== undefined ? { baseRef: body.baseRef } : {}),
          ...(body.name !== undefined ? { name: body.name } : {}),
        })
        return Response.json(stack, {
          status: 201,
          headers: { "cache-control": "private, no-store" },
        })
      }

      // POST /v1/repos/:org/:repo/stacks/:id/rebase
      if (
        method === "POST" &&
        segments[0] === "v1" &&
        segments[1] === "repos" &&
        segments[4] === "stacks" &&
        segments[6] === "rebase" &&
        segments.length === 7
      ) {
        const repoId = `${segments[2]}/${segments[3]}`
        const stackId = segments[5]!
        const rebased = yield* hub.rebaseStack({ actor, repoId, stackId })
        return Response.json(rebased, { headers: { "cache-control": "private, no-store" } })
      }

      // POST /v1/repos/:org/:repo/stacks/:id/land
      if (
        method === "POST" &&
        segments[0] === "v1" &&
        segments[1] === "repos" &&
        segments[4] === "stacks" &&
        segments[6] === "land" &&
        segments.length === 7
      ) {
        const repoId = `${segments[2]}/${segments[3]}`
        const stackId = segments[5]!
        const landed = yield* hub.landStack({ actor, repoId, stackId })
        return Response.json(landed, { headers: { "cache-control": "private, no-store" } })
      }

      // POST /v1/blobs/batch (sibling prefetching for sfsd)
      if (
        method === "POST" &&
        segments[0] === "v1" &&
        segments[1] === "blobs" &&
        segments[2] === "batch" &&
        segments.length === 3
      ) {
        const body = yield* Effect.tryPromise({
          try: () => request.json() as Promise<{ readonly sha256s: ReadonlyArray<string> }>,
          catch: (cause) =>
            new HubStorageError({ operation: "http.batch.json", message: String(cause), cause }),
        })
        const items = yield* hub.getBlobsBatch(actor, body.sha256s, allowedRepos, sandboxScope)
        return new Response(new Uint8Array(encodeBatchResponse(items)), {
          status: 200,
          headers: {
            "content-type": "application/octet-stream",
            "cache-control": "private, no-store",
          },
        })
      }

      // GET /v1/blobs/:sha256
      if (method === "GET" && segments[0] === "v1" && segments[1] === "blobs" && segments.length === 3) {
        const sha256 = segments[2]!
        const bytes = yield* hub.getBlob(actor, sha256, allowedRepos, sandboxScope)
        return new Response(new Uint8Array(bytes), {
          status: 200,
          headers: {
            "content-type": "application/octet-stream",
            "cache-control": "private, no-store",
          },
        })
      }

      // PUT /v1/blobs/:sha256
      if (method === "PUT" && segments[0] === "v1" && segments[1] === "blobs" && segments.length === 3) {
        const sha256 = segments[2]!
        const bytes = yield* readBoundedBodyBytes(request, maxBodyBytes, "http.putBlob.body")
        const stored = yield* hub.putBlob(actor, bytes, sha256 === "auto" ? undefined : sha256, sandboxScope)
        return Response.json(
          { sha256: stored, size: bytes.byteLength },
          { status: 201, headers: { "cache-control": "private, no-store" } },
        )
      }

      // GET /v1/sandboxes/:id
      if (
        method === "GET" &&
        segments[0] === "v1" &&
        segments[1] === "sandboxes" &&
        segments.length === 3
      ) {
        const sandboxId = segments[2]!
        const sbx = yield* hub.getSandbox(actor, sandboxId, allowedRepos)
        return Response.json(
          { ...sbx, ...(delegated ? { owner: "sandbox", allowedActors: [], commitProtocol: "sandbox-generation-v1" } : {}), callerActor: delegated ? "sandbox" : actor },
          { headers: { "cache-control": "private, no-store" } },
        )
      }

      // POST /v1/sandboxes
      if (
        method === "POST" &&
        segments[0] === "v1" &&
        segments[1] === "sandboxes" &&
        segments.length === 2
      ) {
        const body = yield* Effect.tryPromise({
          try: () =>
            request.json() as Promise<{
              readonly sandboxId?: string
              readonly mounts?: ReadonlyArray<{ readonly repoId: string; readonly ref?: string }>
            }>,
          catch: (cause) =>
            new HubStorageError({
              operation: "http.createSandbox.json",
              message: String(cause),
              cause,
            }),
        })
        const sbx = yield* hub.createSandbox({
          actor,
          ...(body.sandboxId !== undefined ? { sandboxId: body.sandboxId } : {}),
          ...(body.mounts !== undefined ? { mounts: body.mounts } : {}),
          ...(allowedRepos !== undefined ? { allowedRepos } : {}),
        })
        return Response.json(
          { ...sbx, callerActor: actor },
          { status: 201, headers: { "cache-control": "private, no-store" } },
        )
      }

      // POST /v1/sandboxes/:id/fork
      if (
        method === "POST" &&
        segments[0] === "v1" &&
        segments[1] === "sandboxes" &&
        segments[3] === "fork" &&
        segments.length === 4
      ) {
        const sourceSandboxId = segments[2]!
        const body = yield* Effect.tryPromise({
          try: async () => {
            const text = await request.text()
            return text.length > 0 ? (JSON.parse(text) as { newSandboxId?: string }) : {}
          },
          catch: (cause) =>
            new HubStorageError({
              operation: "http.forkSandbox.json",
              message: String(cause),
              cause,
            }),
        })
        const forked = yield* hub.forkSandbox({
          actor,
          sourceSandboxId,
          ...(body.newSandboxId !== undefined ? { newSandboxId: body.newSandboxId } : {}),
          ...(allowedRepos !== undefined ? { allowedRepos } : {}),
        })
        return Response.json(
          { ...forked, callerActor: actor },
          { status: 201, headers: { "cache-control": "private, no-store" } },
        )
      }

      // PUT /v1/sandboxes/:id/overlay
      if (
        method === "PUT" &&
        segments[0] === "v1" &&
        segments[1] === "sandboxes" &&
        segments[3] === "overlay" &&
        segments.length === 4
      ) {
        const sandboxId = segments[2]!
        const body = yield* Effect.tryPromise({
          try: () =>
            request.json() as Promise<{
              readonly mounts?: ReadonlyArray<SandboxMountRecord>
              readonly overlay: ReadonlyArray<OverlayEntryRecord>
              readonly expectedGeneration?: number
            }>,
          catch: (cause) =>
            new HubStorageError({
              operation: "http.saveOverlay.json",
              message: String(cause),
              cause,
            }),
        })
        if (delegated && body.mounts !== undefined && (body.mounts.length !== delegated.mounts.length ||
            body.mounts.some((mount) => !delegated.mounts.some((bound) => bound.repoId === mount.repoId &&
              bound.ref === mount.ref && bound.baseCommitId === mount.baseCommitId)))) {
          return yield* Effect.fail(denyScope())
        }
        const updated = yield* hub.saveOverlay({
          actor,
          ...(sandboxScope !== undefined ? { sandboxScope } : {}),
          sandboxId,
          ...(body.mounts !== undefined ? { mounts: body.mounts } : {}),
          ...(body.expectedGeneration !== undefined
            ? { expectedGeneration: body.expectedGeneration }
            : {}),
          ...(allowedRepos !== undefined ? { allowedRepos } : {}),
          overlay: body.overlay,
        })
        return Response.json(
          { ...updated, ...(delegated ? { owner: "sandbox", allowedActors: [] } : {}), callerActor: delegated ? "sandbox" : actor },
          { headers: { "cache-control": "private, no-store" } },
        )
      }

      return Response.json({ error: "not found" }, { status: 404 })
    })

    return yield* dispatch.pipe(
      Effect.catch((e: HubError) =>
        Effect.succeed(
          Response.json({ error: e.message, tag: e._tag, ...(e._tag === "HubInvalidInputError" && e.code !== undefined ? { code: e.code } : {}) }, { status: errorToStatus(e) }),
        ),
      ),
    )
  })
}
