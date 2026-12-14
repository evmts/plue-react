import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { updateComment } from "../../src/live/Comment.vibe"
import { publish } from "../../src/live/GitHub.ts"

const repository = "example/project"
const revision = "a".repeat(40)
const eventSha = "b".repeat(40)
const forbidden = "never-publish-this"
const summary = {
  ok: true,
  revision,
  elapsedMs: 3210,
  results: [{ label: "//api:typecheck", status: "ran" }, { label: "//app:lint", status: "hit" }]
}

describe("job summaries", () => {
  it("appends counts without exposing credentials, logs or attacker-controlled labels", async () => {
    const directory = await mkdtemp(join(tmpdir(), "ci-step-"))
    try {
      const path = join(directory, "summary")
      await writeFile(path, "Previous report\n")
      const env = { GITHUB_STEP_SUMMARY: path }
      await publish(summary, env)
      await publish({ ...summary, results: [] }, env)
      await publish({
        ...summary,
        results: [{ label: "//lib:test", status: "skipped" }, { label: "cancel", status: "cancelled" }]
      }, env)
      await publish({
        ok: false,
        revision: "<img src=x>",
        elapsedMs: Number.NaN,
        results: [{ label: forbidden, status: "failed" }, { label: "@everyone", status: "|[link](url)" }]
      }, { ...env, SMITHERS_PR_TOKEN: forbidden })
      const report = await readFile(path, "utf8")
      expect(report).toContain("Previous report")
      expect(report).toContain("Passed · \`aaaaaaaaaaaa\` · 3.2s")
      expect(report).toContain("| 1 | 1 | 0 | 0 |")
      expect(report).toContain("No checks selected")
      expect(report).toContain("Incomplete")
      expect(report).toContain("Failed")
      expect(report).toContain("| 0 | 0 | 1 | 1 |")
      expect(report).not.toMatch(/never-publish-this|@everyone|<img|NaN|\[link\]/)
      await expect(publish(summary, { GITHUB_STEP_SUMMARY: directory })).resolves.toBeUndefined()
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it("requires explicit permission, valid Actions context and a tested revision", async () => {
    // A hostile repository name must always fail validation before any transport operation.
    const env = {
      SMITHERS_PR_TOKEN: forbidden,
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_REPOSITORY: "../unsafe",
      GITHUB_REF: "refs/pull/47/merge",
      GITHUB_SHA: eventSha
    }
    for (
      const override of [
        { SMITHERS_PR_TOKEN: " ", GITHUB_TOKEN: forbidden },
        { GITHUB_EVENT_NAME: "pull_request_target" },
        { GITHUB_REPOSITORY: "" },
        { GITHUB_REF: "refs/pull/47/head" },
        { GITHUB_SHA: "" },
        { GITHUB_SHA: "short" },
        {}
      ]
    ) {
      await expect(publish(summary, { ...env, ...override })).resolves.toBeUndefined()
    }
    await expect(publish({ ...summary, revision: "bad" }, env)).resolves.toBeUndefined()
  })
})

describe("PR comment protocol", () => {
  it("checks the live PR after listing comments, updates only the bot report and never posts on ambiguous state", async () => {
    const report = { repository, revision, eventSha, token: forbidden, number: "47", markdown: "first" }
    const owner = { full_name: repository }
    const original = {
      number: 47,
      state: "open",
      head: { sha: revision, repo: owner },
      base: { repo: owner },
      merge_commit_sha: eventSha
    }
    const writes: Array<{ method: string | undefined; path: string; body: string }> = []
    const comments: Array<unknown> = []
    const reads: Array<string> = []
    let pull: unknown = original
    let more = false
    let denied = false
    // A loopback HTTP peer exercises the real SDK transport and response decoders without posting to a real PR.
    const server = createServer(async (request, response) => {
      const path = request.url!.split("?")[0]!
      response.setHeader("Content-Type", "application/json")
      if (request.headers.authorization !== `Bearer ${forbidden}` || denied) {
        response.writeHead(403).end("{}")
      } else if (request.method === "GET") {
        reads.push(path)
        if (more) response.setHeader("link", `<${path}?page=2>; rel="next"`)
        response.end(JSON.stringify(path.endsWith("/comments") ? comments : pull))
      } else {
        let json = ""
        for await (const chunk of request) json += chunk
        writes.push({ method: request.method, path, body: JSON.parse(json).body })
        response.end("{}")
      }
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    try {
      const marker = "<!-- smithers-ci:check:v1 -->\n"
      const user = { login: "github-actions[bot]", type: "Bot" }
      comments.push(
        { id: 1, user: { login: "someone", type: "User" }, body: marker + "spoof" },
        { id: 2, user, body: "unrelated" },
        { id: 3, user: null, body: marker },
        { id: 4, user, body: null },
        { id: 5, user: { ...user, type: "User" }, body: marker }
      )
      await updateComment(report, origin)
      expect(reads).toEqual(["/repos/example/project/issues/47/comments", "/repos/example/project/pulls/47"])
      expect(writes).toEqual([{ method: "POST", path: reads[0], body: marker + "first" }])
      comments.push({ id: 6, user, body: writes[0]!.body })
      await updateComment(report, origin)
      expect(writes).toHaveLength(1)
      const next = { ...report, markdown: "updated", revision: eventSha, runId: "567" }
      await updateComment(next, origin)
      expect(writes[1]).toEqual({
        method: "PATCH",
        path: "/repos/example/project/issues/comments/6",
        body: marker + "updated\n\n[View checks](https://github.com/example/project/actions/runs/567)"
      })
      for (
        const change of [
          { state: "closed" },
          { number: 48 },
          { head: { sha: revision, repo: null } },
          { head: { sha: revision, repo: { full_name: "fork/project" } } },
          { base: { repo: { full_name: "other/repo" } } },
          { merge_commit_sha: null }
        ]
      ) {
        pull = { ...original, ...change }
        await updateComment(next, origin)
      }
      pull = original
      await updateComment({ ...next, revision: "c".repeat(40) }, origin)
      more = true
      await updateComment(next, origin)
      denied = true
      await expect(updateComment(next, origin)).rejects.toThrow()
      expect(writes).toHaveLength(2)
    } finally {
      server.closeAllConnections()
      server.close()
    }
  })
})
