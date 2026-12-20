// Synthetic transports exercise failure paths without contacting notification destinations.
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { CanaryMonitorCore, handleCanaryFetch } from '../worker/CanaryCore.ts'

const adapter = db => ({ exec(query, ...args) { const rows = db.prepare(query).all(...args); return { toArray: () => rows } } })

test('status and sensor health expire stale, missing and future evidence', async () => {
  for (const timestampMs of [null, Date.now() - 86400000, Date.now() + 86400000, NaN]) {
    const env = { CANARY_MONITOR: { getByName: () => ({ latestStatus: async () => timestampMs === null ? null : ({ timestampMs, overall: 'green' }) }) } }
    assert.equal((await (await handleCanaryFetch(new Request('https://canary.test/status'), env)).json()).overall, 'unknown')
    assert.equal((await handleCanaryFetch(new Request('https://canary.test/healthz'), env)).status, 503)
  }
})

test('reconstructed monitor retries only failed channels with original payload', async t => {
  const db = new DatabaseSync(':memory:'); t.onTestFinished(() => db.close())
  const requests = []
  const env = { CANARY_WEBHOOK_URL: 'https://notify.invalid/webhook', CANARY_SLACK_WEBHOOK_URL: 'https://notify.invalid/slack', CANARY_FAIL_THRESHOLD: '1' }
  const deps = { fetch: async (url, init) => {
    if (url.startsWith('https://notify.invalid/')) {
      requests.push({ url, body: init.body })
      return new Response(null, { status: url.endsWith('/webhook') && requests.filter(x => x.url === url).length === 1 ? 503 : 204 })
    }
    return new Response('unavailable', { status: 503 })
  } }
  const start = Date.now()
  await new CanaryMonitorCore(adapter(db), env, deps).tick(start)
  await new CanaryMonitorCore(adapter(db), env, deps).tick(start + 300000)
  assert.equal(requests.filter(x => x.url.endsWith('/slack')).length, 1)
  const webhook = requests.filter(x => x.url.endsWith('/webhook'))
  assert.equal(webhook.length, 2)
  assert.equal(webhook[0].body, webhook[1].body)
  assert.equal((await new CanaryMonitorCore(adapter(db), env).history()).alerts[0].deliveryStatus, 'accepted')
})

test('separate CLI processes retain one incident and its recovery with delivery receipts', t => {
  const dir = mkdtempSync(join(tmpdir(), 'canary-continuity-')); t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const preload = join(dir, 'transport.mjs')
  writeFileSync(preload, `globalThis.fetch = async (url) => url === 'https://notify.invalid/' ? new Response(null, {status:204}) : new Response(JSON.stringify({ok:true, service:'smithers-sh'}), {status:process.env.CANARY_TEST_FAIL === '1' ? 503 : 200});`)
  const state = join(dir, 'state.sqlite')
  const out = join(dir, 'report.json')
  for (const fail of ['1', '1', '0']) {
    const child = spawnSync(process.execPath, ['--import', preload, resolve(import.meta.dirname, '../src/canary/cli.ts'), '--no-tls', '--probe', 'api:smithers-sh-health', '--state-file', state, '--notify', '--fail-threshold', '1', '--out', out], { env: { CANARY_TEST_FAIL: fail, CANARY_WEBHOOK_URL: 'https://notify.invalid/' }, encoding: 'utf8' })
    assert.equal(child.status, fail === '1' ? 1 : 0, child.stderr)
    assert.ok(Array.isArray(JSON.parse(readFileSync(out, 'utf8')).alertDeliveries))
  }
  const db = new DatabaseSync(state); t.onTestFinished(() => db.close())
  assert.deepEqual(db.prepare('SELECT kind FROM canary_alerts ORDER BY at').all().map(x => x.kind), ['degraded', 'recovery'])
  assert.equal(db.prepare('SELECT count(*) AS n FROM canary_delivery WHERE accepted = 1').get().n, 2)
})

test('a recovery waits for its incident on a failed channel while other destinations advance', async t => {
  const { SqliteCanaryStore } = await import('../src/canary/state.ts')
  const { drainAlerts } = await import('../src/canary/alerts.ts')
  const db = new DatabaseSync(':memory:')
  t.onTestFinished(() => db.close())
  const store = new SqliteCanaryStore(adapter(db), { failThreshold: 1 })
  for (const ok of [false, true]) {
    const at = Date.now() + (ok ? 300000 : 0)
    store.recordRun({ timestampMs: at, runId: String(at), startedAt: new Date(at).toISOString(),
      overall: ok ? 'green' : 'red', vantage: 'github-actions', durationMs: 10,
      probes: [{ id: 'example', name: 'example', group: 'cloud-api', ok, durationMs: 10, status: ok ? 200 : 503 }],
      counts: { total: 1, passed: Number(ok), failed: Number(!ok) } })
  }
  const calls = []
  const config = { webhookUrl: 'https://notify.invalid/hook', slackWebhookUrl: 'https://notify.invalid/slack' }
  let available = false
  const fetch = async (url, init) => {
    const webhook = url.endsWith('hook')
    calls.push(webhook ? JSON.parse(init.body).event : 'slack')
    return new Response(null, { status: webhook && !available ? 503 : 204 })
  }
  await drainAlerts(store, Date.now(), config, fetch)
  assert.deepEqual(calls, ['degraded', 'slack', 'slack'])
  assert.equal(store.pendingCount(), 2)
  available = true
  await drainAlerts(store, Date.now(), config, fetch)
  assert.deepEqual(calls.slice(3), ['degraded', 'recovery'])
  assert.equal(store.pendingCount(), 0)
})

test('manual diagnostics cannot become the latest state owner or mask a failed scheduled run', async () => {
  const { previousRun } = await import('../src/canary/previous-run.mjs')
  const repo = 'owner/monitor'
  const run = { head_repository: { full_name: repo }, head_branch: 'main', event: 'schedule', id: 41, conclusion: 'failure' }
  const diagnostic = { ...run, id: 43, event: 'workflow_dispatch', display_title: 'Canary diagnostics' }
  const page = (...runs) => ({ total_count: runs.length, workflow_runs: runs })
  assert.equal(previousRun(page(diagnostic, { ...run, head_branch: 'dev', id: 42 }, run), repo), 41)
  assert.equal(previousRun(page(diagnostic), repo), null)
  assert.equal(previousRun(page({ ...diagnostic, display_title: 'Canary monitor' }, run), repo), 43)
  assert.throws(() => previousRun({ ...page(diagnostic), total_count: 101 }, repo))
  assert.throws(() => previousRun({}, repo))
})

test('the last state owner survives queue cancellations and failed restores but never a possible writer', async () => {
  const { stateOwner } = await import('../src/canary/previous-run.mjs')
  const repo = 'owner/monitor'
  const prior = {
    head_repository: { full_name: repo }, head_branch: 'main', event: 'schedule',
    id: 41, run_attempt: 1, status: 'completed', conclusion: 'success'
  }
  const failed = { ...prior, id: 42, conclusion: 'failure' }
  const cancelled = { ...prior, id: 43, conclusion: 'cancelled' }
  const diagnostic = { ...prior, id: 44, event: 'workflow_dispatch', display_title: 'Canary diagnostics' }
  const page = (...runs) => ({ total_count: runs.length, workflow_runs: runs })
  const restore = { name: 'Restore durable state from trusted main run', conclusion: 'failure' }
  const suite = { name: 'Run shared canary suite', conclusion: 'skipped' }
  const upload = { name: 'Preserve durable outbox even on probe or delivery failure', conclusion: 'skipped' }
  const job = {
    name: 'always-on canary (external vantage)', run_id: 42, run_attempt: 1,
    status: 'completed', conclusion: 'failure', steps: [restore, suite, upload]
  }
  const jobs = (...entries) => ({ total_count: entries.length, jobs: entries })
  const history = new Map([[43, jobs()], [42, jobs(job)]])
  const owner = runs => stateOwner(runs, repo, id => history.get(id))
  assert.equal(owner(page(diagnostic, cancelled, failed, prior)), 41)
  assert.equal(owner(page(diagnostic)), null)
  assert.equal(owner(page(cancelled)), 43)
  assert.throws(() => owner({ ...page(cancelled), total_count: 101 }), /incomplete/)
  assert.equal(owner(page({ ...cancelled, run_attempt: 2 }, prior)), 43)
  history.set(43, jobs({ ...job, run_id: 43, conclusion: 'cancelled' }))
  assert.equal(owner(page(cancelled, prior)), 43)
  for (const entries of [
    jobs(), jobs(job, job), jobs({ ...job, run_id: 19 }), jobs({ ...job, run_attempt: 2 }),
    jobs({ ...job, steps: [restore, suite] }),
    jobs({ ...job, steps: [restore, suite, suite, upload] }),
    jobs({ ...job, steps: [restore, { ...suite, conclusion: 'failure' }, upload] }),
    jobs({ ...job, steps: [restore, suite, { ...upload, conclusion: 'success' }] }),
    jobs({ ...job, steps: [{ ...restore, conclusion: 'success' }, suite, upload] })
  ]) {
    history.set(42, entries)
    assert.equal(owner(page(failed, prior)), 42)
  }
  history.set(42, { total_count: 2, jobs: [job] })
  assert.throws(() => owner(page(failed, prior)), /Incomplete canary job history/)
})

test('history reports the entire backlog even when only the newest alert is requested', async t => {
  const db = new DatabaseSync(':memory:'); t.onTestFinished(() => db.close())
  const core = new CanaryMonitorCore(adapter(db), { CANARY_FAIL_THRESHOLD: '1', CANARY_REPEAT_ALERT_AFTER_MS: '10000' },
    { fetch: async () => new Response('', { status: 503 }) })
  await core.tick(Date.now() - 600000)
  await core.tick(Date.now() - 300000)
  const history = await core.history(1)
  assert.equal(history.configuredChannelCount, 0)
  assert.equal(history.pendingAlertCount, 2)
  assert.equal(history.alerts.length, 1)
})

test('email through the observer waits for provider acceptance and does not leak upstream errors', async t => {
  const db = new DatabaseSync(':memory:'); t.onTestFinished(() => db.close())
  const notices = []
  const env = { CANARY_EMAIL_RECIPIENT_SHA256: 'a'.repeat(64), CANARY_FAIL_THRESHOLD: '1',
    CI_OBSERVER: { getByName(name) {
      assert.equal(name, 'ci-observe')
      return { canaryMail: async notice => { notices.push(notice); return notices.length === 2 } }
    } } }
  const transport = { fetch: async () => { throw Error('private payload') } }
  const at = Date.now() - 600000
  const one = new CanaryMonitorCore(adapter(db), env, transport)
  assert.equal((await one.tick(at)).pendingAlertCount, 1)
  assert.equal((await one.history()).configuredChannelCount, 1)
  const next = new CanaryMonitorCore(adapter(db), env, transport)
  assert.equal((await next.tick(at + 300000)).pendingAlertCount, 0)
  await next.tick(at + 600000)
  assert.equal(notices.length, 2)
  assert.deepEqual(notices[0], notices[1])
  assert.equal(notices[0].at, at)
  assert.ok(notices[0].failed.length > 0)
  assert.ok(notices[0].failed.every(id => /^[a-z0-9][a-z0-9:_./-]{0,95}$/.test(id)))
  assert.ok(!JSON.stringify(notices).includes('private payload'))
  assert.equal((await next.history()).alerts[0].deliveryStatus, 'accepted')
})

test('a single passing sample between failures does not page a recovery', async () => {
  const { evaluateTransitions } = await import('../src/canary/state.ts')
  let states = new Map()
  const events = []
  for (const [index, ok] of [false, false, true, false, false, true, true].entries()) {
    const report = { timestampMs: 1700000000000 + index * 300000, probes: [{ id: 'api', ok, durationMs: 10, status: ok ? 200 : 503 }],
      counts: { total: 1, failed: Number(!ok), passed: Number(ok) }, overall: ok ? 'green' : 'red', vantage: 'fixture' }
    const result = evaluateTransitions(states, report, { failThreshold: 2, recoverThreshold: 2 })
    states = result.nextStates
    for (const transition of result.transitions) events.push([index, transition.kind])
  }
  assert.deepEqual(events, [[1, 'green_to_red'], [6, 'red_to_green']])
})
