/**
 * Run with Node 24+ from the repository root:
 *   node .smithers/flows/evidence/state/state-bench.mjs > state-timings.json
 *
 * This measures reader.call in one local process, excluding construction, setup,
 * assertions and serialization. Cold means empty history. Warm repeats the
 * question on that reader, including retries for missing or stale evidence.
 * No production data, network, persistent store, process startup or MCP transport.
 */
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { replayResults, workspaceResults } from './WorkspaceResults.ts'
import { createReader } from './State.ts'
import { githubPushHistory, githubWorkflow, htmlPage, npmCommand, recorded, tlsExpiry } from './Sources.ts'

const at = Date.UTC(2026, 0, 1)
const ttlMs = 60_000
const samples = 40
const budgetMs = { cold: 60_000, warm: 30_000 }
const cases = [
  { name: 'storage retry case', verdict: 'verified', status: 'pass' },
  { name: 'grouped retry attribution', verdict: 'verified', status: 'pass' },
  { name: 'matching failures in replay', verdict: 'blocked', status: 'fail' },
  { name: 'cancelled pushes without jobs', verdict: 'blocked', status: 'fail' },
  { name: 'active step beside a failure', verdict: 'unknown', status: 'pending' },
  { name: 'five minute queue', verdict: 'blocked', status: 'fail' },
  { name: 'matching', verdict: 'verified', status: 'pass' },
  { name: 'overview', verdict: 'blocked', status: 'fail', size: 40 },
  { name: 'wide', verdict: 'verified', status: 'pass', size: 32 },
  { name: 'different revision', verdict: 'unknown', status: 'pass', conflict: true },
  { name: 'failure links', verdict: 'unknown', status: 'pending' },
  { name: 'certificate due', verdict: 'blocked', status: 'fail' },
  { name: 'older homepage', verdict: 'blocked', status: 'fail', conflict: true },
  { name: 'missing CLI alias', verdict: 'blocked', status: 'fail' },
  { name: 'failed check', verdict: 'blocked', status: 'fail' },
  { name: 'pending check', verdict: 'unknown', status: 'pending' },
  { name: 'expired', verdict: 'unknown', status: 'stale', retry: true },
  { name: 'missing', verdict: 'unknown', status: 'unavailable', retry: true, conflict: true },
  { name: 'deadline', verdict: 'unknown', status: 'timeout', retry: true, conflict: true }
]

function trial(scenario) {
  const ids = Array.from({ length: scenario.size ?? 2 }, (_, i) => 'check' + i)
  const calls = ids.map(() => 0)
  const sources = ids.map((id, i) => recorded({
    id, label: id, owner: 'operations', url: 'https://example.org/' + id, ttlMs
  }, async signal => {
    calls[i]++
    const good = { at, status: 'pass', detail: id, subject: scenario.name === 'missing CLI alias' ? '1.0.0' : 'revision-a' }
    if (i > 0) return good
    switch (scenario.name) {
      case 'storage retry case': {
        const key = 'c'.repeat(64)
        const reason = 'it passed, but failed when confined to its declared inputs'
        const report = {
          version: 1, ok: true, shard: { index: 0, count: 1 },
          counts: { ran: 1, failed: 0, hit: 0, skipped: 0 }, notStored: [{ reason, count: 1 }],
          results: [{
            label: '//pkg:test', status: 'ran', durationMs: 700000, notStored: reason, discardedTestKey: key,
            discardedCase: { backend: 'postgres', index: 5, total: 8, reason: 'timeout', ms: 842 }, parts: { ms: { failedConfinement: 1400 } }
          }]
        }
        const summary = workspaceResults(1, [{ index: 0, report }], new Map(), {
          testFiles: new Map([['pkg', new Map([[key, 'test/Storage.test.ts']])]]), budgetMs: 300000
        })
        const retry = summary?.slowRetry
        if (!retry) return undefined
        return { ...good, detail: retry.file + ' · ' + retry.matrix + ' · ' + retry.ms + 'ms of ' + retry.targetMs + 'ms' }
      }
      case 'grouped retry attribution': {
        const parent = '//pkg:test'
        const key = 'a'.repeat(64)
        const reason = 'it passed, but failed when confined to its declared inputs'
        const report = {
          version: 1, ok: true, shard: { index: 0, count: 1 },
          counts: { ran: 1, failed: 0, hit: 0, skipped: 0 }, notStored: [{ reason, count: 1 }],
          results: [{
            label: parent + '#test/First.test.ts', status: 'ran', durationMs: 6000,
            slowestTest: { key: 'b'.repeat(64), ms: 1500 },
            notStored: reason, discardedTestKey: key, parts: { ms: { failedConfinement: 4100 } }
          }]
        }
        const summary = workspaceResults(1, [{ index: 0, report }], new Map(), {
          testFiles: new Map([['pkg', new Map([[key, 'test/Failed.test.ts'], ['b'.repeat(64), 'test/Slow.test.ts']])]]),
          testGroups: new Set([parent]), budgetMs: 6000
        })
        assert.deepEqual(summary?.slowTests, [{ file: 'pkg/test/Slow.test.ts', shard: 0, ms: 1500 }])
        const group = summary?.discardedGroups[0]
        const budget = summary?.budget
        if (!group || !budget) return undefined
        return { ...good, detail: group.file + ' · discarded group ' + group.ms + 'ms · timed isolation ' + budget.isolation.timed + '/' + budget.ran }
      }
      case 'matching failures in replay': {
        const history = Array.from({ length: 11 }, (_, n) => n.toString(16).repeat(40))
        const scope = { job: 'ci.yml:build', repository: 'example/app', history }
        const jobs = { replayed: 1, total: 1 }
        const commits = history.slice(1).map((commit, index) => {
          const failed = index === 1 ? 1 : 0
          const run = { ok: !failed, counts: { hit: 0, ran: 2 - failed, failed, skipped: 0 }, wallMs: 100 }
          return { commit, jobs, baseline: run, normal: run, mismatches: [] }
        })
        const result = replayResults(scope, {
          version: 1, repository: scope.repository, jobs, commits, flaky: 0, mismatches: 0,
          asked: { jobs: [scope.job], needed: [], notAsked: 3 },
          firstRun: { commit: history[0], baselineMs: 200, normalMs: 210 }
        })
        if (!result || result.passed !== 9 || result.bothFailed !== 1 || !result.headPassed) return undefined
        return { ...good, status: result.bothFailed ? 'fail' : 'pass' }
      }
      case 'different revision': return { ...good, subject: 'revision-b' }
      case 'overview':
      case 'failed check': return { ...good, status: 'fail' }
      case 'failure links': return { ...good, status: 'pending',
        references: Array.from({ length: 50 }, (_, j) => ({ label: 'Failed job ' + j, path: '/jobs/' + j })) }
      case 'pending check': return { ...good, status: 'pending' }
      case 'expired': return { ...good, at: at - ttlMs }
      case 'missing': return undefined
      case 'deadline': return new Promise(resolve => signal.addEventListener('abort', () => resolve(undefined)))
      default: return good
    }
  }))
  if (scenario.name === 'certificate due') {
    sources[0] = tlsExpiry({ id: ids[0], label: 'Certificate', owner: 'ops', ttlMs, url: 'https://example.org/' }, async () => {
      calls[0]++
      return at + 86400000
    }, 14, () => at)
  }
  if (scenario.name === 'older homepage') {
    sources[0] = htmlPage({ id: ids[0], label: 'Homepage', owner: 'release', ttlMs, url: 'https://example.org/' }, async () => {
      calls[0]++
      return new Response('<main>' + 'x'.repeat(380_000) + '</main>', { headers: { 'content-type': 'text/html' } })
    }, { guide: html => html.includes('<main>'), diagram: html => html.includes('<svg>') }, () => at)
  }
  if (scenario.name === 'missing CLI alias') {
    sources[0] = npmCommand({ id: ids[0], label: 'CLI', owner: 'release', ttlMs }, async () => {
      calls[0]++
      return Response.json({ name: 'tool', version: '1.0.0', bin: { tool: 'bin.js' } })
    }, 'tool', ['tool', 'tool-cli'], 'latest', () => at)
  }
  const pushes = scenario.name === 'cancelled pushes without jobs'
  let jobReads = 0
  if (pushes) {
    const repository = { full_name: 'example/team' }
    const workflow_runs = Array.from({ length: 10 }, (_, i) => ({
      id: i + 1, run_attempt: 1, repository, head_repository: repository,
      head_sha: 'a'.repeat(40), event: 'push', path: '.github/workflows/ci.yml', head_branch: 'main',
      status: 'completed', conclusion: 'cancelled', created_at: new Date(at - i * 1000).toISOString().replace('.000Z', 'Z')
    }))
    sources[0] = githubPushHistory({ id: ids[0], label: 'Recent pushes', ttlMs, owner: 'ops' }, async url => {
      if (url.endsWith('/jobs?per_page=1')) {
        jobReads++
        return Response.json({ total_count: 0, jobs: [] })
      }
      calls[0]++
      return Response.json({ total_count: 10, workflow_runs })
    }, { repository: repository.full_name, file: 'ci.yml', branch: 'main' }, () => at)
  }
  const observeStep = scenario.name === 'active step beside a failure'
  if (observeStep || scenario.name === 'five minute queue') {
    const revision = 'a'.repeat(40)
    sources[0] = githubWorkflow({ id: ids[0], label: 'Latency', owner: 'release', ttlMs }, async url => {
      if (!url.includes('/workflows/')) {
        const job = { run_id: 1, run_attempt: 1, head_sha: revision }
        const jobs = observeStep ? [
          { ...job, id: 2, name: 'Test', status: 'completed', conclusion: 'failure', steps: [
            { name: 'Build', status: 'completed', conclusion: 'failure' },
            { name: 'Verify', status: 'completed', conclusion: 'failure' }
          ] },
          { ...job, id: 3, name: 'Linux', status: 'in_progress', started_at: '2025-12-31T23:56:00Z',
            steps: [{ name: 'Install', status: 'in_progress', started_at: '2025-12-31T23:57:00Z' }] }
        ] : []
        return Response.json({ total_count: jobs.length, jobs })
      }
      calls[0]++
      return Response.json({ workflow_runs: [{
        id: 1, head_repository: { full_name: 'example/team' }, head_branch: 'main', event: 'push',
        head_sha: revision, path: '.github/workflows/ci.yml', status: 'pending', run_attempt: 1,
        created_at: new Date(at - 300_000).toISOString().replace('.000Z', 'Z')
      }] })
    }, { repository: 'example/team', file: 'ci.yml', branch: 'main', event: 'push',
      ...(observeStep ? { jobs: ['Linux', 'Test'], steps: ['Install', 'Build', 'Verify'], runningSteps: true }
        : { requiredJobs: ['Build'], budgetSeconds: 300 }) }, () => at)
    sources[1] = recorded({ id: ids[1], label: 'Main', owner: 'release', url: 'https://example.org/main', ttlMs },
      async () => {
        calls[1]++
        return { at, status: 'pass', detail: 'current', subject: revision }
      })
  }
  // The widest overview spans two overlapping topics. Each remains within
  // its own 32-source limit. Shared reads must still happen only once.
  const release = ids.slice(0, 32)
  const preview = ids.slice(Math.max(1, ids.length - 32))
  const reader = createReader({
    sources, now: () => at, timeoutMs: 10,
    topics: {
      release: { label: 'Release', required: release, match: pushes || scenario.name === 'certificate due' ? undefined : [release] },
      preview: { label: 'Preview', required: preview }
    },
    overviews: { overview: { label: 'What can ship?', topics: ['preview', 'release'] } }
  })
  return async phase => {
    const start = performance.now()
    const answer = await reader.call({ topic: scenario.name === 'overview' ? 'overview' : 'release' })
    const elapsed = performance.now() - start
    const context = scenario.name + ' ' + phase
    assert.equal(answer.isError, false, context)
    const { decisions, evidence, headline } = answer.structuredContent
    if (scenario.name === 'overview') {
      assert.deepEqual(decisions.map(d => d.verdict), ['verified', 'blocked'])
      assert.equal(answer.structuredContent.verdict, undefined)
    }
    const { verdict, conflicts } = decisions?.[1] ?? answer.structuredContent
    assert.equal(verdict, scenario.verdict, context)
    assert.ok(headline.includes(scenario.verdict), context)
    assert.deepEqual(conflicts, scenario.conflict ? [ids] : [], context)
    const order = scenario.name === 'overview' ? [...new Set([...preview, ...release])] : ids
    assert.deepEqual(evidence.map(item => item.id), order, context)
    assert.deepEqual(evidence.map(item => item.status), order.map(id => id === ids[0] ? scenario.status : 'pass'), context)
    if (pushes) {
      assert.equal(jobReads, 10)
      assert.match(evidence[0].detail, /10 cancelled .10 with no jobs listed/)
      assert.equal(evidence[0].references.length, 10)
    }
    if (observeStep) {
      assert.match(evidence[0].detail, /1 failed, 1 open.*Build failed · Verify failed · https:.*job\/2/)
      assert.equal(evidence[0].references.filter(ref => ref.url.endsWith('/job/2')).length, 1)
      assert.equal(evidence[0].references[2].label, 'Workflow age · 5 min')
      assert.equal(evidence[0].references[1].label, 'Running job · Linux · 4 min · Install · 3 min')
      assert.ok(evidence[0].references[1].url.endsWith('/job/3'))
    }
    if (scenario.name === 'storage retry case') {
      assert.equal(evidence[0].detail, 'pkg/test/Storage.test.ts · postgres case 5 of 8 (timeout, 842ms) · 1400ms of 700000ms')
    }
    if (scenario.name === 'grouped retry attribution') {
      assert.equal(evidence[0].detail, 'pkg/test/Failed.test.ts · discarded group 4100ms · timed isolation 1/1')
      assert.doesNotMatch(JSON.stringify(answer), /First[.]test|a{64}/)
    }
    if (scenario.name === 'five minute queue') assert.match(evidence[0].detail, /Target missed.*age 300s.*No jobs reported/)
    if (scenario.name === 'missing CLI alias') {
      assert.equal(evidence[0].detail, 'tool@1.0.0 declares tool · lacks tool-cli')
    }
    if (scenario.name === 'certificate due') assert.match(evidence[0].detail, /TLS expiry .*minimum 14d/)
    if (scenario.name === 'older homepage') assert.equal(evidence[0].detail, 'HTML differs · diagram')
    if (scenario.name === 'failure links') {
      assert.deepEqual(evidence[0].references, Array.from({ length: 50 }, (_, j) => ({
        label: 'Failed job ' + j, url: 'https://example.org/jobs/' + j
      })))
      assert.equal(answer.content[0].text.split('https://example.org/jobs/').length, 51)
    }
    assert.deepEqual(calls, ids.map((_, i) => !i && phase === 'warm' && scenario.retry ? 2 : 1), context)
    assert.ok(Number.isFinite(elapsed) && elapsed >= 0)
    return elapsed
  }
}

const results = []
for (const scenario of cases) {
  const times = { cold: [], warm: [] }
  for (let i = 0; i < samples; i++) {
    const run = trial(scenario)
    times.cold.push(await run('cold'))
    times.warm.push(await run('warm'))
  }
  for (const [phase, ms] of Object.entries(times)) {
    const p95 = ms.toSorted((a, b) => a - b)[Math.ceil(ms.length * 0.95) - 1]
    results.push({
      scenario: scenario.name, phase, p95, withinBudget: p95 <= budgetMs[phase], ms
    })
  }
}
console.log(JSON.stringify({
  node: process.version, platform: process.platform, arch: process.arch, samples, budgetMs, results
}))
if (results.some(result => !result.withinBudget)) process.exitCode = 1
