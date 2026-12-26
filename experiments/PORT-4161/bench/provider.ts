// A stand-in for the git host, on 127.0.0.1, serving one bare repository two ways: the documented REST routes that
// `@smthrs/effect-code-storage` calls (plus grep, archive and commit diff, which the provider's public SDK has and the
// package does not), and real git smart HTTP through `git http-backend`.
//
// REST answers are computed before timing starts, so REST costs the network alone: a lower bound that favours the
// REST arms. Git answers are computed live by git, which counts against the git arm.
import { execFileSync, spawn } from "node:child_process"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { gzipSync } from "node:zlib"

export interface Network {
  readonly rttMs: number
  /** Shared by every connection. */
  readonly mbitPerSecond: number
}

const GIT = { maxBuffer: 2 ** 30 } as const
export const git = (repo: string, ...args: ReadonlyArray<string>): Buffer =>
  execFileSync("git", ["-C", repo, ...args], GIT)

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const readBody = async (request: IncomingMessage): Promise<Buffer> => {
  const parts: Array<Buffer> = []
  for await (const part of request) parts.push(part as Buffer)
  return Buffer.concat(parts)
}

/** `git grep`'s answer as path, line and text. Exit status 1 means no match. */
export const gitGrep = (repo: string, commit: string, pattern: string, flags: ReadonlyArray<string>) => {
  let out: string
  try {
    out = git(repo, "grep", "-I", "-n", "-z", ...flags, "-e", pattern, commit).toString("utf8")
  } catch (error) {
    if ((error as { status?: number }).status === 1) return []
    throw error
  }
  // With -z: "<commit>:<path>\0<line>\0<text>\n"
  return out.split("\n").slice(0, -1).map((row) => {
    const [path, line, ...text] = row.split("\0")
    return { path: path!.slice(commit.length + 1), line: Number(line), text: text.join("\0") }
  })
}

interface Tree {
  readonly entries: ReadonlyArray<{ path: string; type: string; mode: string; id: string }>
  readonly blobs: ReadonlyMap<string, Buffer>
}

const readCommit = (repo: string, commit: string): Tree => {
  const entries = git(repo, "ls-tree", "-r", "-z", commit).toString("utf8").split("\0").slice(0, -1).map((row) => {
    const [meta, path] = row.split("\t")
    const [mode, type, id] = meta!.split(" ")
    return { path: path!, type: type!, mode: mode!, id: id! }
  }).filter(({ type }) => type === "blob")
  const batch = execFileSync("git", ["-C", repo, "cat-file", "--batch"], {
    ...GIT,
    input: entries.map(({ id }) => `${id}\n`).join("")
  })
  const blobs = new Map<string, Buffer>()
  let at = 0
  for (const { path } of entries) {
    const end = batch.indexOf(10, at)
    const size = Number(batch.subarray(at, end).toString().split(" ")[2])
    blobs.set(path, batch.subarray(end + 1, end + 1 + size))
    at = end + size + 2
  }
  return { entries, blobs }
}

export const startProvider = async (repo: string) => {
  let network: Network = { rttMs: 0, mbitPerSecond: Infinity }
  let requests = 0
  let bytes = 0
  let free = 0
  let refusing: number | undefined
  const trees = new Map<string, Tree>()
  const answers = new Map<string, Buffer>()

  const treeOf = (commit: string): Tree => {
    let tree = trees.get(commit)
    if (tree === undefined) trees.set(commit, tree = readCommit(repo, commit))
    return tree
  }
  const archiveOf = (commit: string): Buffer => {
    let answer = answers.get(`archive ${commit}`)
    if (answer === undefined) {
      answer = gzipSync(git(repo, "archive", "--format=tar", commit), { level: 6 })
      answers.set(`archive ${commit}`, answer)
    }
    return answer
  }
  const grepOf = (key: string): Buffer => {
    let answer = answers.get(key)
    if (answer === undefined) {
      const { flags, pattern, ref } = JSON.parse(key) as { flags: Array<string>; pattern: string; ref: string }
      answer = gzipSync(JSON.stringify({ matches: gitGrep(repo, ref, pattern, flags), has_more: false }))
      answers.set(key, answer)
    }
    return answer
  }
  const diffOf = (base: string, sha: string): Buffer => {
    const key = `diff ${base} ${sha}`
    let answer = answers.get(key)
    if (answer === undefined) {
      const rows = git(repo, "diff", "--name-status", "--no-renames", "-z", base, sha).toString("utf8").split("\0")
      const files: Array<{ state: string; path: string }> = []
      for (let i = 0; i + 1 < rows.length; i += 2) files.push({ state: rows[i]!, path: rows[i + 1]! })
      answers.set(key, answer = gzipSync(JSON.stringify({ files })))
    }
    return answer
  }

  /** Sends one chunk when the shared link has room for it. */
  const send = async (response: ServerResponse, chunk: Buffer) => {
    for (let at = 0; at < chunk.length; at += 16384) {
      const part = chunk.subarray(at, at + 16384)
      bytes += part.length
      if (network.mbitPerSecond !== Infinity) {
        const now = performance.now()
        free = Math.max(now, free) + (part.length * 8) / (network.mbitPerSecond * 1000)
        if (free - now > 2) await sleep(free - now)
      }
      if (!response.write(part) && !response.destroyed) {
        await new Promise<void>((resolve) => {
          const go = () => {
            response.off("drain", go).off("close", go)
            resolve()
          }
          response.on("drain", go).on("close", go)
        })
      }
    }
  }
  const answer = async (response: ServerResponse, status: number, headers: Record<string, string>, body: Buffer) => {
    response.writeHead(status, headers)
    await send(response, body)
    response.end()
  }
  const refuse = (response: ServerResponse, status: number, code: string) =>
    answer(response, status, { "content-type": "application/json" }, Buffer.from(JSON.stringify({ code })))

  const gitHttp = async (request: IncomingMessage, response: ServerResponse, path: string, query: string) => {
    const child = spawn("git", ["-c", "uploadpack.allowFilter=true", "http-backend"], {
      env: {
        PATH: process.env["PATH"],
        GIT_PROJECT_ROOT: repo,
        GIT_HTTP_EXPORT_ALL: "1",
        PATH_INFO: path,
        QUERY_STRING: query,
        REQUEST_METHOD: request.method,
        CONTENT_TYPE: request.headers["content-type"] ?? "",
        GIT_PROTOCOL: String(request.headers["git-protocol"] ?? ""),
        GIT_CONFIG_COUNT: "2",
        GIT_CONFIG_KEY_0: "uploadpack.allowFilter",
        GIT_CONFIG_VALUE_0: "true",
        GIT_CONFIG_KEY_1: "safe.directory",
        GIT_CONFIG_VALUE_1: "*"
      },
      stdio: ["pipe", "pipe", "ignore"]
    })
    child.stdin.on("error", () => undefined)
    request.pipe(child.stdin)
    let head = Buffer.alloc(0)
    let started = false
    for await (const part of child.stdout) {
      if (started) {
        await send(response, part as Buffer)
        continue
      }
      head = Buffer.concat([head, part as Buffer])
      const end = head.indexOf("\r\n\r\n")
      if (end < 0) continue
      const headers: Record<string, string> = {}
      let status = 200
      for (const row of head.subarray(0, end).toString().split("\r\n")) {
        const colon = row.indexOf(":")
        const name = row.slice(0, colon).toLowerCase()
        if (name === "status") status = parseInt(row.slice(colon + 1), 10)
        else headers[name] = row.slice(colon + 1).trim()
      }
      response.writeHead(status, headers)
      started = true
      await send(response, head.subarray(end + 4))
    }
    response.end()
  }

  const handle = async (request: IncomingMessage, response: ServerResponse) => {
    requests++
    await sleep(network.rttMs)
    if (refusing !== undefined) return refuse(response, refusing, "capacity")
    if (request.headers.authorization === undefined) return refuse(response, 401, "unauthorized")
    const url = new URL(request.url!, "http://provider")
    const gitPath = /^\/[^/]+(?:\/[^/]+)*\.git(\/.*)$/.exec(url.pathname)
    if (gitPath !== null) return gitHttp(request, response, gitPath[1]!, url.search.slice(1))
    const action = /^\/api\/repos\/[^/]+\/(files|file|grep|archive|diff)$/.exec(url.pathname)?.[1]
    const ref = url.searchParams.get("ref") ?? ""
    const packed = { "content-type": "application/json", "content-encoding": "gzip" }
    if (action === "files") {
      const all = treeOf(ref).entries
      const start = Number(url.searchParams.get("cursor") ?? "0")
      const end = start + Number(url.searchParams.get("limit") ?? "1000")
      const key = `files ${ref} ${start} ${end}`
      if (!answers.has(key)) {
        const entries = all.slice(start, end).map(({ mode, path, type }) => ({ path, type, mode }))
        answers.set(key, gzipSync(JSON.stringify({
          paths: entries.map(({ path }) => path),
          ref,
          entries,
          has_more: end < all.length,
          ...(end < all.length ? { next_cursor: String(end) } : {})
        })))
      }
      return answer(response, 200, packed, answers.get(key)!)
    }
    if (action === "file") {
      const blob = treeOf(ref).blobs.get(url.searchParams.get("path") ?? "")
      if (blob === undefined) return refuse(response, 404, "not_found")
      // Compressed when that helps, which the real service is not known to do.
      const key = `file ${ref} ${url.searchParams.get("path")}`
      if (!answers.has(key)) answers.set(key, gzipSync(blob))
      const small = answers.get(key)!
      return small.length < blob.length
        ? answer(response, 200, { "content-encoding": "gzip" }, small)
        : answer(response, 200, { "content-length": String(blob.length) }, blob)
    }
    if (action === "grep") return answer(response, 200, packed, grepOf((await readBody(request)).toString()))
    if (action === "archive") return answer(response, 200, {}, archiveOf(ref))
    if (action === "diff") return answer(response, 200, packed, diffOf(url.searchParams.get("base")!, ref))
    return refuse(response, 404, "route_not_found")
  }

  const server = createServer((request, response) => {
    handle(request, response).catch(() => response.destroy())
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

  return {
    origin,
    use: (next: Network) => {
      network = next
      free = 0
    },
    /** Every request answers this status, as when the month's read budget is spent. */
    refuse: (status: number | undefined) => {
      refusing = status
    },
    /** Computes every REST answer the bench will ask for, so none is timed. */
    warm: async (paths: ReadonlyArray<{ path: string; body?: string }>) => {
      const before = network
      network = { rttMs: 0, mbitPerSecond: Infinity }
      for (const { body, path } of paths) {
        const response = await fetch(origin + path, {
          headers: { authorization: "Bearer warm" },
          ...(body === undefined ? {} : { method: "POST", body })
        })
        await response.arrayBuffer()
      }
      network = before
    },
    meter: () => {
      const read = { requests, bytes }
      requests = 0
      bytes = 0
      return read
    },
    close: () => {
      server.closeAllConnections()
      server.close()
    }
  }
}
export type Provider = Awaited<ReturnType<typeof startProvider>>
