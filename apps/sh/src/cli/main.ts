#!/usr/bin/env node
/**
 * smithers-sh local / bare-metal CLI client.
 *
 * Uses the exact same client protocol as the smithers.sh browser app so you can attach
 * to any Cloudflare or bare-metal sandbox directly from your local terminal, fork sandboxes,
 * list/create/merge stacked changesets, or pipe MCP traffic.
 *
 * Usage:
 *   smithers-sh attach [--url https://smithers.sh] [--token <jwt>] [--repo org/repo] [--sandbox <id>]
 *   smithers-sh gift
 *   smithers-sh ls [--url ...] [--token ...]
 *   smithers-sh fork <sandboxId> [--branch name]
 *   smithers-sh changeset create <sandboxId> <title>
 *   smithers-sh changeset merge <changesetId>
 */
import { parseArgs } from "node:util"
import { canonicalSlug } from "../protocol/Repository.ts"
import { Effect } from "effect"
import WebSocket from "ws"
import type { TerminalClientMessage, TerminalServerMessage } from "../protocol/Schemas.ts"
import { makeFetchHubClient } from "../client/HubClient.ts"

const parseCommand = (args: string[]) => {
  let parsed
  try {
    parsed = parseArgs({
      args, allowPositionals: true, tokens: true,
      options: {
        url: { type: "string" }, token: { type: "string" }, repo: { type: "string" },
        sandbox: { type: "string" }, branch: { type: "string" }, parent: { type: "string" },
      },
    })
  } catch {
    throw new Error("Unknown option or missing option value.")
  }
  for (const name of ["repo", "sandbox"]) {
    if (parsed.tokens.filter((token) => token.kind === "option" && token.name === name).length > 1) {
      throw new Error("Supply each repository or sandbox target once.")
    }
  }
  return parsed
}

const parseRepo = (value: string) => {
  const [owner, name, ...rest] = value.split("/")
  const slug = canonicalSlug(owner, name)
  if (!slug || rest.length) {
    throw new Error("Expected a repository in owner/repo form.")
  }
  const slash = slug.indexOf("/")
  return { org: slug.slice(0, slash), repo: slug.slice(slash + 1) }
}

const main = async () => {
  const { values, positionals: positional } = parseCommand(process.argv.slice(2))
  const cmd = positional[0] ?? "attach"
  // Redemption is person-only. Never collect a code, session cookie or
  // delegated token on the command line.
  if (cmd === "gift") {
    if (positional.length !== 1 || Object.keys(values).length) throw new Error("Usage: smithers-sh gift")
    console.log("Sign in to redeem or check your team gift at https://smithers.sh/cloud?gift=1")
    return
  }
  const baseUrl = values.url ?? process.env.SMITHERS_HUB_URL ?? "http://127.0.0.1:8787"
  const token = values.token ?? process.env.SMITHERS_TOKEN
  const client = makeFetchHubClient({ baseUrl, ...(token ? { token } : {}) })

  if (cmd === "ls") {
    const repoArg = values.repo
    const res = await Effect.runPromise(
      client.listSandboxes(repoArg === undefined ? undefined : parseRepo(repoArg)),
    )
    for (const sb of res.sandboxes) {
      const label = sb.repo ? `${sb.repo.org}/${sb.repo.repo}:${sb.branch}` : `empty:${sb.branch}`
      const driver = sb.lease.driver ? `driver=${sb.lease.driver.label}` : "no driver"
      console.log(`${sb.id}\t${label}\t${sb.status}\t${driver}`)
    }
    return
  }

  if (cmd === "fork") {
    const sourceSandboxId = positional[1]
    if (!sourceSandboxId) {
      console.error("Usage: smithers-sh fork <sandboxId> [--branch <name>]")
      process.exit(1)
    }
    const branch = values.branch
    const res = await Effect.runPromise(
      client.forkSandbox(branch ? { sourceSandboxId, branch } : { sourceSandboxId }),
    )
    console.log(JSON.stringify(res.sandbox, null, 2))
    return
  }

  if (cmd === "changeset") {
    const sub = positional[1]
    if (sub === "create") {
      const sandboxId = positional[2]
      const title = positional.slice(3).join(" ")
      if (!sandboxId || !title) {
        console.error("Usage: smithers-sh changeset create <sandboxId> <title>")
        process.exit(1)
      }
      const parentChangesetId = values.parent ?? null
      const cs = await Effect.runPromise(
        client.createChangeset({ sandboxId, title, parentChangesetId }),
      )
      console.log(JSON.stringify(cs, null, 2))
      return
    }
    if (sub === "merge") {
      const changesetId = positional[2]
      if (!changesetId) {
        console.error("Usage: smithers-sh changeset merge <changesetId>")
        process.exit(1)
      }
      const res = await Effect.runPromise(client.mergeChangeset(changesetId))
      console.log(JSON.stringify(res, null, 2))
      return
    }
  }

  if (cmd !== "attach") {
    throw new Error(cmd === "add"
      ? "Request or add the repository on smithers.sh."
      : "Expected attach, ls, gift, fork, changeset create, or changeset merge.")
  }

  if (values.branch !== undefined || values.parent !== undefined || positional.length > 2) {
    throw new Error("Unexpected attach arguments.")
  }
  if ((values.repo !== undefined && positional[1] !== undefined) ||
      (values.sandbox !== undefined && (values.repo !== undefined || positional[1] !== undefined))) {
    throw new Error("Choose one repository or sandbox to attach to.")
  }
  if (values.sandbox !== undefined && !values.sandbox.trim()) throw new Error("Expected a sandbox ID.")
  let sandboxId = values.sandbox
  if (!sandboxId) {
    const repoArg = values.repo ?? positional[1]
    if (repoArg !== undefined) {
      const res = await Effect.runPromise(
        client.openSandbox({ kind: "repo", ...parseRepo(repoArg) }),
      )
      sandboxId = res.sandbox.id
    } else {
      const res = await Effect.runPromise(client.openSandbox({ kind: "empty" }))
      sandboxId = res.sandbox.id
    }
  }

  const ws = new WebSocket(client.wsUrlFor(sandboxId, "header"), {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  })
  let canSend = false
  let replayed = false
  let reportedFailure = false

  const sendMsg = (msg: TerminalClientMessage) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg))
  }
  const sendSize = () => {
    if (replayed && canSend && process.stdin.isTTY) {
      sendMsg({ type: "resize", cols: process.stdout.columns || 120, rows: process.stdout.rows || 36 })
    }
  }

  ws.addEventListener("open", () => {
    if (process.stdin.isTTY) {
      process.stdin.setRawMode(true)
      process.stdin.setEncoding("utf8")
      process.stdin.resume()
      process.stdin.on("data", (chunk: string) => {
        // Ctrl-] detaches cleanly like telnet / zmux
        if (chunk === "\u001d") {
          ws.close(1000)
          return
        }
        if (replayed && canSend) sendMsg({ type: "input", data: chunk })
      })
      process.stdout.on("resize", sendSize)
    }
  })

  ws.addEventListener("message", (event) => {
    try {
      const msg = JSON.parse(String(event.data)) as TerminalServerMessage
      if (msg.type === "replay" || msg.type === "output") {
        process.stdout.write(msg.data)
        if (msg.type === "replay") {
          replayed = true
          sendSize()
        }
      } else if (msg.type === "lease") {
        const gained = !canSend && msg.youAreDriver
        canSend = msg.youAreDriver
        if (gained) sendSize()
      } else if (msg.type === "error") {
        process.stderr.write(`\r\n[smithers.sh] ${msg.message}\r\n`)
      }
    } catch {
      // Ignore malformed frames
    }
  })

  ws.addEventListener("error", () => {
    reportedFailure = true
    process.stderr.write("\r\n[smithers.sh] Terminal connection failed.\r\n")
  })
  ws.addEventListener("close", (event) => {
    if (process.stdin.isTTY) process.stdin.setRawMode(false)
    const failed = reportedFailure || (event.code !== 1000 && event.code !== 1001)
    if (failed && !reportedFailure) process.stderr.write("\r\n[smithers.sh] Terminal disconnected.\r\n")
    process.exit(failed ? 1 : 0)
  })
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err))
  process.exit(1)
})
