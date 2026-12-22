import { spawn } from "node:child_process"
import type { ContainerRunner, FetchFn, GitWriteAdapter, WriteAuthorization } from "./updates.ts"

// ---------------------------------------------------------------------------
// GitWriteAdapter: public GitHub tar archive + Git Data API
// ---------------------------------------------------------------------------

const SHA_HEX_40 = /^[0-9a-f]{40}$/
const SAFE_REF = /^[a-zA-Z0-9_./-]+$/
const ALLOWED_FILE_PATHS = new Set(["package.json", "package-lock.json"])
const API_TIMEOUT_MS = 30_000
const STRICT_B64 = /^[A-Za-z0-9+/]*={0,2}$/

export function createGitWriteAdapter(fetchFn: FetchFn): GitWriteAdapter {
  async function authedFetch(url: string, token: string, init?: RequestInit): Promise<Response> {
    return fetchFn(url, {
      ...init,
      redirect: "error",
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
      headers: {
        ...((init?.headers as Record<string, string> | undefined) ?? {}),
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json"
      }
    })
  }

  return {
    async getArchive(auth: WriteAuthorization): Promise<Uint8Array> {
      if (!SHA_HEX_40.test(auth.baseSha)) throw new Error("Invalid baseSha")
      const url = `https://github.com/${auth.repo.owner}/${auth.repo.name}/archive/${auth.baseSha}.tar.gz`
      const resp = await fetchFn(url, { signal: AbortSignal.timeout(API_TIMEOUT_MS) })
      if (!resp.ok) throw new Error(`Archive fetch failed: HTTP ${resp.status}`)
      return new Uint8Array(await resp.arrayBuffer())
    },

    async branchExists(auth: WriteAuthorization, branch: string): Promise<boolean> {
      if (!SAFE_REF.test(branch)) throw new Error("Invalid branch name")
      const url = `https://api.github.com/repos/${auth.repo.owner}/${auth.repo.name}/git/ref/heads/${branch}`
      const resp = await authedFetch(url, auth.token)
      if (resp.status === 404) return false
      if (resp.ok) return true
      throw new Error(`Branch check failed: HTTP ${resp.status}`)
    },

    async publishFiles(auth: WriteAuthorization, opts: {
      readonly branch: string
      readonly title: string
      readonly body: string
      readonly files: ReadonlyArray<{ readonly path: string; readonly content: string }>
    }): Promise<{ readonly number: number; readonly url: string }> {
      if (!SAFE_REF.test(opts.branch)) throw new Error("Invalid branch name")
      if (opts.files.length < 1 || opts.files.length > ALLOWED_FILE_PATHS.size) {
        throw new Error(`Publish expects 1-${ALLOWED_FILE_PATHS.size} files, got ${opts.files.length}`)
      }
      for (const f of opts.files) {
        if (!ALLOWED_FILE_PATHS.has(f.path)) {
          throw new Error(`Publish restricted to ${[...ALLOWED_FILE_PATHS].join(", ")}; got ${f.path}`)
        }
      }
      const api = `https://api.github.com/repos/${auth.repo.owner}/${auth.repo.name}`

      const refResp = await authedFetch(`${api}/git/ref/heads/${auth.baseBranch}`, auth.token)
      if (!refResp.ok) throw new Error(`Failed to resolve base branch: HTTP ${refResp.status}`)
      const refData = await refResp.json() as { object: { sha: string } }
      if (refData.object.sha !== auth.baseSha) {
        throw new Error("Base branch has moved since authorization was issued")
      }

      const existingPrsResp = await authedFetch(
        `${api}/pulls?state=open&head=${auth.repo.owner}:${opts.branch}&per_page=1`,
        auth.token
      )
      if (!existingPrsResp.ok) {
        throw new Error(`Failed to check existing PRs: HTTP ${existingPrsResp.status}`)
      }
      const existing = await existingPrsResp.json() as ReadonlyArray<{ number: number }>
      if (existing.length > 0) {
        throw new Error(`PR already exists for branch ${opts.branch}`)
      }

      const baseCommitResp = await authedFetch(`${api}/git/commits/${auth.baseSha}`, auth.token)
      if (!baseCommitResp.ok) throw new Error(`Failed to read base commit: HTTP ${baseCommitResp.status}`)
      const baseCommit = await baseCommitResp.json() as { tree: { sha: string } }
      const baseTreeSha = baseCommit.tree.sha

      const blobs: Array<{ path: string; sha: string }> = []
      for (const file of opts.files) {
        const blobResp = await authedFetch(`${api}/git/blobs`, auth.token, {
          method: "POST",
          body: JSON.stringify({
            content: Buffer.from(file.content, "utf-8").toString("base64"),
            encoding: "base64"
          })
        })
        if (!blobResp.ok) throw new Error(`Blob creation failed: HTTP ${blobResp.status}`)
        const blob = await blobResp.json() as { sha: string }
        blobs.push({ path: file.path, sha: blob.sha })
      }

      const treeResp = await authedFetch(`${api}/git/trees`, auth.token, {
        method: "POST",
        body: JSON.stringify({
          base_tree: baseTreeSha,
          tree: blobs.map((b) => ({ path: b.path, mode: "100644", type: "blob", sha: b.sha }))
        })
      })
      if (!treeResp.ok) throw new Error(`Tree creation failed: HTTP ${treeResp.status}`)
      const tree = await treeResp.json() as { sha: string }

      const commitResp = await authedFetch(`${api}/git/commits`, auth.token, {
        method: "POST",
        body: JSON.stringify({
          message: opts.title,
          tree: tree.sha,
          parents: [auth.baseSha]
        })
      })
      if (!commitResp.ok) throw new Error(`Commit creation failed: HTTP ${commitResp.status}`)
      const commit = await commitResp.json() as { sha: string }

      const refCreateResp = await authedFetch(`${api}/git/refs`, auth.token, {
        method: "POST",
        body: JSON.stringify({ ref: `refs/heads/${opts.branch}`, sha: commit.sha })
      })
      if (!refCreateResp.ok) throw new Error(`Ref creation failed: HTTP ${refCreateResp.status}`)

      const prResp = await authedFetch(`${api}/pulls`, auth.token, {
        method: "POST",
        body: JSON.stringify({
          title: opts.title,
          body: opts.body,
          head: opts.branch,
          base: auth.baseBranch
        })
      })
      if (!prResp.ok) throw new Error(`PR creation failed: HTTP ${prResp.status}`)
      const pr = await prResp.json() as { number: number; html_url: string }

      if (auth.labels.length > 0) {
        await authedFetch(`${api}/issues/${pr.number}/labels`, auth.token, {
          method: "POST",
          body: JSON.stringify({ labels: [...auth.labels] })
        })
      }

      return { number: pr.number, url: pr.html_url }
    }
  }
}

// ---------------------------------------------------------------------------
// ContainerRunner: Docker spawn (no shell), no mounts, fresh per call
// ---------------------------------------------------------------------------

const DEFAULT_NODE_IMAGE = "node:22-slim"
const DEFAULT_TIMEOUT_MS = 300_000
const MAX_OUTPUT_BYTES = 10 * 1024 * 1024
const SAFE_DOCKER_NET = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/
const REJECTED_NETWORKS = new Set(["host", "bridge", "default"])

export interface ContainerRunnerOptions {
  readonly image?: string
  readonly timeoutMs?: number
  readonly registryNetwork?: string | undefined
  readonly enabled: true
}

export type ExecFn = (
  argv: ReadonlyArray<string>,
  stdin: Uint8Array,
  timeoutMs: number
) => Promise<{ exitCode: number; stdout: string; stderr: string }>

export function defaultExecFn(): ExecFn {
  return (argv, stdin, timeoutMs) =>
    new Promise((resolve, reject) => {
      const [cmd, ...args] = argv as [string, ...Array<string>]
      const proc = spawn(cmd, args, {
        shell: false,
        stdio: ["pipe", "pipe", "pipe"],
        timeout: timeoutMs,
        env: { PATH: process.env["PATH"] ?? "", HOME: process.env["HOME"] ?? "" }
      })

      const stdoutChunks: Array<Buffer> = []
      let stdoutLen = 0
      const stderrChunks: Array<Buffer> = []
      let stderrLen = 0

      proc.stdout.on("data", (chunk: Buffer) => {
        if (stdoutLen < MAX_OUTPUT_BYTES) {
          stdoutChunks.push(chunk)
          stdoutLen += chunk.length
        }
      })
      proc.stderr.on("data", (chunk: Buffer) => {
        if (stderrLen < MAX_OUTPUT_BYTES) {
          stderrChunks.push(chunk)
          stderrLen += chunk.length
        }
      })

      proc.stdin.on("error", (err) => reject(new Error(`Container stdin error: ${err.message}`)))
      proc.on("error", (err) => reject(new Error(`Container process error: ${err.message}`)))
      proc.on("close", (code) => {
        resolve({
          exitCode: code ?? 1,
          stdout: Buffer.concat(stdoutChunks).toString("utf-8").slice(0, MAX_OUTPUT_BYTES),
          stderr: ""
        })
      })

      proc.stdin.write(stdin)
      proc.stdin.end()
    })
}

export function createContainerRunner(
  opts: ContainerRunnerOptions,
  execFn?: ExecFn
): ContainerRunner {
  const image = opts.image ?? DEFAULT_NODE_IMAGE
  const maxTimeout = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const exec = execFn ?? defaultExecFn()
  const network = opts.registryNetwork ?? "none"
  if (!SAFE_DOCKER_NET.test(network)) {
    throw new Error(`Invalid Docker network name: ${network}`)
  }
  if (REJECTED_NETWORKS.has(network) || network.startsWith("container:")) {
    throw new Error(`Rejected Docker network: ${network}; use an operator-managed isolated network`)
  }

  return {
    async runFromArchive(runOpts) {
      if (!opts.enabled) throw new Error("ContainerRunner not enabled")
      const timeout = Math.min(runOpts.timeoutMs, maxTimeout)

      let overridesBytes = Buffer.alloc(0)
      if (runOpts.extraFiles) {
        for (const f of runOpts.extraFiles) {
          if (!ALLOWED_FILE_PATHS.has(f.path)) {
            throw new Error(`Extra file restricted to ${[...ALLOWED_FILE_PATHS].join(", ")}; got ${f.path}`)
          }
          if (!STRICT_B64.test(f.contentBase64)) {
            throw new Error(`Invalid base64 for ${f.path}`)
          }
        }
        const lines = runOpts.extraFiles.map((f) =>
          `base64 -d <<'__EOF__' > /tmp/work/${f.path}\n${f.contentBase64}\n__EOF__`
        )
        overridesBytes = Buffer.from(lines.join("\n") + "\n" + runOpts.command + "\n", "utf-8")
      }

      const archiveBuf = Buffer.from(runOpts.archive)
      const overridesLen = overridesBytes.length

      const script = overridesLen > 0
        ? `set -e; head -c ${archiveBuf.length} > /tmp/archive.tar.gz; head -c ${overridesLen} > /tmp/overrides.sh; mkdir -p /tmp/work; cd /tmp/work; tar xzf /tmp/archive.tar.gz --strip-components=1; sh -e /tmp/overrides.sh`
        : `set -e; mkdir -p /tmp/work; cd /tmp/work; tar xzf - --strip-components=1; ${runOpts.command}`

      const dockerArgv: Array<string> = [
        "docker",
        "run",
        "--rm",
        "-i",
        `--network=${network}`,
        "--memory=1g",
        "--cpus=2",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--user=node",
        "--workdir=/tmp",
        image,
        "sh",
        "-c",
        script
      ]

      const stdinPayload = overridesLen > 0
        ? Buffer.concat([archiveBuf, overridesBytes])
        : archiveBuf

      const result = await exec(dockerArgv, new Uint8Array(stdinPayload), timeout)
      return { exitCode: result.exitCode, output: result.stdout }
    }
  }
}
