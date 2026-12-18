import { ceiling, spendable } from "./Cost.ts"
import type { GiftFunding } from "./Gifts.ts"
import { ciViews, relay } from "./CiView.ts"
import { CLOUD_FORK_INSTANCE } from "../../../mvp/src/features/billing/contract.ts"
import { Effect } from "effect"
import { logCloudOutcome } from "../RequestTelemetry.ts"
import type { SandboxExecResponse } from "../../src/protocol/Schemas.ts"
import { canonicalSlug } from "../../src/protocol/Repository.ts"
import { digest, type Sql } from "./Cache.ts"
import { teamClassifier, type TeamClassifierRow } from "./TeamClassifier.ts"

// The operator allocates *settled net* plan revenue once, independently of the
// prepaid fork hold. Only one Hub owns a funding ID. Never trust a guest price.
interface Grant {
  team: string
  repo: string
  members: string[]
  isolatedSfsView?: boolean
  fundingId: string
  expiresAt: number
  netMicroUsd: number
  overheadMicroUsd: number
}
const id = (s: unknown): s is string => typeof s === "string" && /^[a-zA-Z0-9_.:-]{1,128}$/.test(s)
const positive = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) > 0
function grants(value: unknown): Grant[] {
  if (typeof value !== "string" || value.length > 65536) return []
  try {
    const plans: Grant[] = JSON.parse(value)
    if (!Array.isArray(plans) || plans.length > 128 ||
      new Set(plans.map(p => p.fundingId)).size !== plans.length) return []
    for (const p of plans) {
      const [owner, name] = p.repo.split("/")
      if (!id(p.team) || !id(p.fundingId) || canonicalSlug(owner, name) !== p.repo ||
          !Array.isArray(p.members) || !p.members.every(id) || !positive(p.expiresAt) ||
          !positive(p.netMicroUsd) || !positive(p.overheadMicroUsd)) return []
    }
    return plans
  } catch { return [] }
}

const result = (exitCode: number, output: string, durationMs = 0): SandboxExecResponse => ({ exitCode, output, durationMs })
const pending = result(-1, "CI running. Poll with the same request ID.")
const interrupted = result(2, "CI interrupted. No successful check was recorded.")
const target = /^\/\/[A-Za-z0-9_.@+\/-]*:[A-Za-z0-9_.@+\/-]+$/
const quote = (word: string) => "'" + word.replaceAll("'", "'\\''") + "'"

const safeSfsViewId = /^[A-Za-z0-9._-]{1,128}$/

/**
 * Opt-in SFS isolated CoW view configuration for {@link checkCommand}.
 *
 * When supplied, AgentCi forks an ephemeral private CoW view via the container's
 * loopback SFS daemon (after verifying `fuse.sfs` in `/proc/self/mountinfo`),
 * runs `smthrs ci` inside `<mountRoot>/.views/<viewId>`, and tears down the view in
 * the `EXIT` trap so CI never mutates the developer's live `/s/<repo>` tree.
 */
export interface IsolatedSfsViewOptions {
  readonly viewId: string
  readonly ctlUrl?: string | undefined
  readonly mountRoot?: string | undefined
  readonly includeDirty?: boolean | undefined
}

// Only the host chooses the working directory and command. Model output is
// advisory scheduler input, never a shell command or target selection.
export function checkCommand(
  repo: string,
  seconds: number,
  hints: readonly string[],
  options?: { readonly progressId?: string; readonly isolatedSfsView?: IsolatedSfsViewOptions | undefined },
) {
  const order = hints.filter(label => target.test(label)).join("\n")
  const view = options?.isolatedSfsView
  const setup: string[] = []
  if (view !== undefined) {
    if (!safeSfsViewId.test(view.viewId) || view.viewId === "." || view.viewId === "..") {
      throw new Error(`Invalid isolated SFS viewId: ${view.viewId}`)
    }
    const mountRoot = view.mountRoot ?? "/s"
    const ctlUrl = view.ctlUrl ?? "http://127.0.0.1:7781"
    const payload = JSON.stringify({
      viewId: view.viewId,
      repoId: repo,
      includeDirty: view.includeDirty ?? true,
      includeScratch: true,
      writable: true,
      ephemeral: true,
    })
    const deleteUrl = `${ctlUrl}/ctl/views/${encodeURIComponent(view.viewId)}`
    if (!/^http:\/\/127\.0\.0\.1:[0-9]{1,5}$/.test(ctlUrl)) throw new Error("SFS requires a local controller")
    setup.push(
      'controller=${SFS_CTL_TOKEN:?SFS controller unavailable}',
      'unset SFS_CTL_TOKEN',
      'created=0',
      `cleanup() { rm -rf -- "$tmp"; if [ "$created" = 1 ]; then curl --max-time 5 -fsS -X DELETE -H "Authorization: Bearer $controller" ${quote(deleteUrl)} >/dev/null 2>&1 || true; fi; }`,
      "trap cleanup EXIT",
      `awk -v target=${quote(mountRoot)} '$5 == target { for (i = 7; i <= NF; i++) if ($i == "-") { fs = $(i + 1); if (fs == "fuse.sfs" || substr(fs, 1, 9) == "fuse.sfs.") found = 1; break } } END { exit !found }' /proc/self/mountinfo || exit 3`,
      `curl --max-time 10 -fsS -X POST -H 'Content-Type: application/json' -H "Authorization: Bearer $controller" -d ${quote(payload)} ${quote(`${ctlUrl}/ctl/views`)} >/dev/null`,
      "created=1",
      "cd " + quote(`${mountRoot}/.views/${view.viewId}`),
    )
  } else {
    setup.push("cd " + quote("/s/" + repo))
  }
  const progressId = options?.progressId
  return [
    "set -eu",
    'tmp=$(mktemp -d)',
    "trap 'rm -rf -- \"$tmp\"' EXIT",
    ...setup,
    'cli=./node_modules/.bin/smthrs',
    'test -x "$cli" || exit 3',
    "export SMITHERS_CI_PRIORITY=" + quote(order),
    'viewer=""',
    ...(progressId && /^[a-f0-9]{64}$/.test(progressId) ? [
      'export SMITHERS_CI_RUN_FILE="$tmp/progress"',
      'node -e ' + quote(relay) + ' "$tmp/progress" ' + progressId + " " + seconds + " >/dev/null 2>&1 &",
      'viewer=$!',
    ] : []),
    "rc=0",
    'timeout -k 5s ' + seconds + 's "$cli" ci //... --jobs ' + Math.floor(CLOUD_FORK_INSTANCE.vcpu) + ' --results-file "$tmp/result" >/dev/null 2>&1 || rc=$?',
    'if [ -n "${viewer:-}" ]; then kill "$viewer" 2>/dev/null || true; fi',
    'case "$rc" in 0|1) ;; *) exit "$rc" ;; esac',
    // Strip verbose telemetry and command metadata before crossing the machine boundary.
    'node -e \'const fs=require("node:fs"), f=process.argv[1]; if(fs.statSync(f).size>16777216) process.exit(2); const {ok,counts,results}=JSON.parse(fs.readFileSync(f,"utf8")); const summary={ok,counts,results:results.map(({label,status,durationMs})=>({label,status,durationMs}))}; try { const path=process.env.SMITHERS_CI_RUN_FILE; if (fs.lstatSync(path).isFile() && fs.statSync(path).size<=524288) {const plan=JSON.parse(fs.readFileSync(path,"utf8").split("\\n",1)[0]).plan.map(({label,needs})=>({label,needs})); if(Buffer.byteLength(JSON.stringify({...summary,plan}))<260000) summary.plan=plan} } catch {} console.log(JSON.stringify(summary))\' "$tmp/result" 2>/dev/null || exit 2',
    'exit "$rc"',
  ].join("\n")
}

function receipt(run: SandboxExecResponse) {
  if (run.output.length > 256 * 1024 || (run.exitCode !== 0 && run.exitCode !== 1)) return
  try {
    const { ok, results, counts } = JSON.parse(run.output)
    if (ok !== (run.exitCode === 0) || !Array.isArray(results) || !results.length || results.length > 2000) return
    const seen = new Set<string>()
    const tally: Record<string, number> = { ran: 0, hit: 0, failed: 0, skipped: 0 }
    const rows: TeamClassifierRow[] = []
    for (const { label, status, durationMs } of results) {
      if (typeof label !== "string" || label.length > 160 || !target.test(label) || seen.has(label) ||
        typeof status !== "string" || !Object.hasOwn(tally, status) ||
        !Number.isFinite(durationMs) || durationMs < 0) return
      seen.add(label)
      tally[status] = tally[status]! + 1
      rows.push({ label, status, durationMs })
    }
    if (Object.keys(tally).some(k => counts[k] !== tally[k]) ||
      (ok ? tally.failed || tally.skipped : !tally.failed)) return
    return rows
  } catch { return }
}

interface Fork { giftId?: string; owner: { id: string; personId?: string }; started?: number; seconds: number }
interface Ports {
  sql: Sql
  transaction: <A>(body: () => A) => A
  giftFunding?: GiftFunding
  onGiftCheckPassed?: (fundingId: string, now: number) => void
  plans: unknown
  now: () => number
  active: (sandboxId: string) => Fork | undefined
  background: (task: Promise<void>) => void
}

export function agentCi({ sql, transaction, plans, now, active, background, giftFunding, onGiftCheckPassed }: Ports) {
  const roster = grants(plans)
  const classifier = teamClassifier(sql)
  sql.exec(`CREATE TABLE IF NOT EXISTS sh_ci_runs (
    run TEXT PRIMARY KEY, box TEXT NOT NULL, funding TEXT NOT NULL, cost INTEGER NOT NULL,
    deadline INTEGER NOT NULL, expires INTEGER NOT NULL, generation INTEGER NOT NULL, receipt TEXT)`)
  sql.exec(`CREATE TABLE IF NOT EXISTS sh_ci_budget (
    funding TEXT PRIMARY KEY, scope TEXT NOT NULL, expires INTEGER NOT NULL, budget INTEGER NOT NULL,
    reserved INTEGER NOT NULL DEFAULT 0)`)
  sql.exec("CREATE INDEX IF NOT EXISTS sh_ci_box ON sh_ci_runs(box)")
  sql.exec("CREATE INDEX IF NOT EXISTS sh_ci_live ON sh_ci_runs(box,deadline) WHERE receipt IS NULL")
  sql.exec("CREATE INDEX IF NOT EXISTS sh_ci_retention ON sh_ci_runs(expires)")

  const views = ciViews(sql, now)
  const check = (box: string, requestId: string, actor: string, repo: string,
    revision: () => Effect.Effect<number, Error>,
    execute: (command: string) => Effect.Effect<SandboxExecResponse, Error>) => Effect.gen(function* () {
    const generation = yield* revision()
    if (!Number.isSafeInteger(generation) || generation < 0) {
      logCloudOutcome("agent_ci", "infrastructure")
      return yield* Effect.fail(new Error("Workspace revision unavailable."))
    }
    const fork = active(box)
    const start = now()
    if (!fork?.started || !fork.owner.personId || actor !== fork.owner.id ||
      !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(requestId)) {
      logCloudOutcome("agent_ci", "policy")
      return yield* Effect.fail(new Error("A running prepaid fork and UUID request ID are required."))
    }
    const eligible = roster.filter(p => p.repo === repo && p.expiresAt > start && p.members.includes(fork.owner.personId!))
    // A sponsored box can only draw on its original gift, never a paid plan.
    const gift = fork.giftId !== undefined
      ? giftFunding?.(fork.giftId, fork.owner.personId, repo, start) : undefined
    const grant = fork.giftId !== undefined ? gift : eligible.length === 1 ? eligible[0] : undefined
    if (!grant) {
      logCloudOutcome("agent_ci", "policy")
      return yield* Effect.fail(new Error("No active paid team CI allocation for this repository."))
    }
    const scope = digest(JSON.stringify([grant.team, repo]))
    const run = digest(JSON.stringify([box, requestId.toLowerCase()]))
    const prior = sql.exec("SELECT receipt,deadline,generation,funding FROM sh_ci_runs WHERE run=?", run).toArray()[0]
    if (prior && prior.funding !== grant.fundingId) return result(2, "Allocation changed. Run CI with a fresh request ID.")
    if (prior && prior.generation !== generation) return result(2, "Workspace changed. Run CI with a fresh request ID.")
    if (prior) return prior.receipt ? JSON.parse(String(prior.receipt)) as SandboxExecResponse
      : start <= Number(prior.deadline) ? pending : interrupted

    const windowEndsAt = "windowEndsAt" in grant ? grant.windowEndsAt : grant.expiresAt
    const stop = Math.min(fork.started + fork.seconds * 1000, windowEndsAt ?? Infinity)
    const seconds = Math.min(900, Math.floor((stop - start) / 1000) - 15)
    if (seconds < 10) {
      logCloudOutcome("agent_ci", "quota")
      return yield* Effect.fail(new Error("Insufficient paid time left for CI."))
    }
    const cost = ceiling(gift ? 900 : seconds, grant.overheadMicroUsd)
    const budget = "netMicroUsd" in grant ? spendable(grant.netMicroUsd) : grant.sponsorBudget
    const budgetExpires = grant.expiresAt ?? 0
    const runExpires = Math.max(grant.expiresAt ?? 0, fork.started! + fork.seconds * 1000)
    const deadline = start + (seconds + 15) * 1000
    // No asynchronous gap between admission and reservation. Never reclaim
    // an uncertain execution or a failed check as unused plan capacity.
    sql.exec("DELETE FROM sh_ci_runs WHERE run IN (SELECT run FROM sh_ci_runs WHERE expires<=? LIMIT 32)", start)
    const admitted = transaction(() => {
      if (sql.exec("SELECT 1 FROM sh_ci_runs WHERE box=? AND receipt IS NULL AND deadline>=? LIMIT 1",
        box, start).toArray().length || Number(sql.exec("SELECT count(*) AS n FROM sh_ci_runs WHERE box=?", box).toArray()[0]?.n) >= 128) return false
      // Pin a funding period even when its last receipt has expired. Extending
      // an old ID or reusing another team's pool must never reset a budget.
      // A gift in pending_activation uses expires=0 until its one-time activation pins the 30-day end.
      sql.exec("INSERT OR IGNORE INTO sh_ci_budget(funding,scope,expires,budget) VALUES(?,?,?,?)",
        grant.fundingId, scope, budgetExpires, budget)
      const held = sql.exec(`UPDATE sh_ci_budget SET reserved=reserved+?
        WHERE funding=? AND scope=? AND expires=? AND budget=? AND reserved<=budget-? RETURNING reserved`,
        cost, grant.fundingId, scope, budgetExpires, budget, cost)
      if (!held.toArray().length) return false
      sql.exec("INSERT INTO sh_ci_runs(run,box,funding,cost,deadline,expires,generation) VALUES(?,?,?,?,?,?,?)",
        run, box, grant.fundingId, cost, deadline, runExpires, generation)
      return true
    })
    if (!admitted) {
      logCloudOutcome("agent_ci", "quota")
      return yield* Effect.fail(new Error("CI already running or paid allocation exhausted."))
    }
    logCloudOutcome("agent_ci", "pending")
    try { views.start(run) } catch { logCloudOutcome("ci_view_start", "optional_failure") }
    const hints = classifier.priorities(scope)
    const work = Effect.gen(function* () {
      const completed = yield* Effect.result(execute(checkCommand(repo, seconds, hints, {
        progressId: run,
        ...(grant.isolatedSfsView === true ? { isolatedSfsView: { viewId: 'ci-' + run } } : {}),
      })))
      const response = completed._tag === "Success" ? completed.success : undefined
      const after = yield* Effect.result(revision())
      const rows = response && after._tag === "Success" && after.success === generation &&
        active(box)?.owner.id === actor && now() <= deadline ? receipt(response) : undefined
      let summary = response?.exitCode === 3
        ? result(2, "Install a priority-capable smthrs CLI in the workspace before running CI.")
        : response?.exitCode === 124 ? result(2, "CI timed out within the funded session.") : interrupted
      if (response && rows) {
        const failures = rows.filter(r => r.status === "failed").map(r => r.label)
        const hits = rows.filter(r => r.status === "hit").length
        const output = JSON.stringify({ targets: rows.length, hits, failed: failures.length,
          failures: failures.slice(0, 20), priorityHints: hints.length })
        summary = result(response.exitCode, output, response.durationMs)
        try { classifier.observe(scope, run, rows) } catch { logCloudOutcome("ci_learning", "optional_failure") }
        if (gift && response.exitCode === 0) {
          try { onGiftCheckPassed?.(gift.fundingId, now()) } catch { logCloudOutcome("gift_check", "optional_failure") }
        }
      }
      sql.exec("UPDATE sh_ci_runs SET receipt=? WHERE run=?", JSON.stringify(summary), run)
      logCloudOutcome("agent_ci", rows ? summary.exitCode === 0 ? "success" : "customer_failure" : completed._tag === "Failure" ? "infrastructure" : "interrupted", now() - start)
      try { views.finish(run, rows, rows && response ? JSON.parse(response.output).plan : undefined) } catch { logCloudOutcome("ci_view_finish", "optional_failure") }
    })
    background(Effect.runPromise(work).catch(() => {
      logCloudOutcome("agent_ci", "infrastructure", now() - start)
      // A dropped provider connection must never leave a successful report.
      sql.exec("UPDATE sh_ci_runs SET receipt=? WHERE run=? AND receipt IS NULL", JSON.stringify(interrupted), run)
    }))
    return pending
  })
  return Object.assign(check, { views })
}
