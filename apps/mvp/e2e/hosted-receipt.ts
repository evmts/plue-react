// Only the dedicated, opted-in deployment smoke test produces this evidence.
// Do not copy log records, commands, tokens, repository names or workflow output.
import { mkdirSync, renameSync, writeFileSync } from "node:fs"
import { randomUUID } from "node:crypto"
import { homedir } from "node:os"
import { join } from "node:path"

type Call = { job: unknown; call: unknown; outcome: unknown }
type Published = { sha: string; statuses: ReadonlyArray<{ context: string; state: string; description: string }> }

export function writeHostedReceipt(
  sha: string,
  calls: ReadonlyArray<Call>,
  published: Published,
  dir = join(homedir(), ".smithers", "ci-health"),
) {
  const status = published.statuses.find((s) => s.context === "smithers/ci")
  if (!/^[a-f0-9]{40}$/.test(sha) || published.sha !== sha || status?.state !== "success" || status.description !== "Passed")
    throw Error("Hosted CI status missing or mismatched")
  const steps = ["lint-install", "lint-run", "test-install", "test-run"]
  const completedSteps: string[] = []
  const checkouts = calls.filter((c) => c.call === "checkout")
  const commands = calls.filter((c) => c.call === "step")
  if (checkouts.length !== 2 || commands.length !== 4) throw Error("Unexpected hosted CI call count")
  for (const name of ["lint", "test"]) {
    const exact = checkouts.filter((c) => c.job === name && c.outcome === "exact")
    const passed = commands.filter((c) => c.job === name && c.outcome === "passed")
    if (exact.length !== 1 || passed.length !== 2) throw Error("Missing exact checkout or successful step")
    completedSteps.push(name + "-install", name + "-run")
  }
  const receipt = { at: Date.now(), ok: true, sha, checkoutSha: sha, steps, completedSteps,
    verdict: "success", github: { sha: published.sha, verdict: status.state } }
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const temp = join(dir, ".hosted-" + randomUUID())
  writeFileSync(temp, JSON.stringify(receipt), { mode: 0o600, flag: "wx" })
  renameSync(temp, join(dir, "hosted.json"))
}
