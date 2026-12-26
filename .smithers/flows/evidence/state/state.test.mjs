import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createReader } from './State.ts'
import { compareWorkspaceKeys, replayResults, workspaceResults } from './WorkspaceResults.ts'
import { documentJson, endpoint, githubPushHistory, githubWorkflow, htmlPage, npmCommand, npmManifest, npmRollout, recorded, tlsExpiry } from './Sources.ts'

const epoch = Date.UTC(2026, 0, 1)
const now = () => epoch
const info = id => ({
  id, label: id.toUpperCase(), owner: 'ops', url: 'https://example.org/' + id, ttlMs: 100, next: 'check ' + id
})
const pass = (at = epoch) => ({ at, status: 'pass', detail: 'ready' })
const source = (id, value = pass()) => recorded(info(id), async () => value)
const options = (sources, match) => ({
  now, sources, topics: { release: { label: 'Release', required: sources.map(s => s.id), match } }
})
async function answer(reader, refresh = false, topic = 'release') {
  const result = await reader.call({ topic, refresh })
  assert.equal(result.isError, false, JSON.stringify(result.content))
  const { structuredContent: data, content } = result
  assert.equal(content[0].type, 'text')
  assert.ok(content[0].text.startsWith(data.headline))
  return data
}

test('text dates evidence against the answer clock across UTC midnight and failed refreshes', async () => {
  let clock = epoch
  const seen = recorded(info('seen'), async () => {
    if (clock !== epoch) throw new Error()
    return pass(epoch - 25)
  })
  const missing = recorded(info('missing'), async () => { throw new Error() })
  const reader = createReader({
    now: () => clock, sources: [seen, missing],
    topics: {
      build: { label: 'Build', required: ['seen'] },
      deploy: { label: 'Deploy', required: ['missing'] }
    },
    overviews: { launch: { label: 'Launch', topics: ['build', 'deploy'] } }
  })
  const first = await reader.call({ topic: 'build' })
  assert.match(first.content[0].text, /Answered at 2026-01-01T00:00:00.000Z/)
  assert.match(first.content[0].text, /Observed 2025-12-31T23:59:59.975Z \(25 ms old\)/)
  clock += 40
  const cached = await reader.call({ topic: 'build' })
  assert.match(cached.content[0].text, /\(65 ms old\)/)
  clock += 3_661_000
  const { content, structuredContent: data } = await reader.call({ topic: 'launch', refresh: true })
  const text = content[0].text
  assert.equal(text.split('Answered at ').length, 2)
  assert.ok(text.includes('Answered at ' + data.asOf))
  assert.equal(data.evidence[0].ageMs, 3_661_065)
  assert.ok(text.includes('Observed ' + data.evidence[0].observedAt + ' (1h 1m 1s old)'))
  assert.match(text, /SEEN \[unavailable\] Last known: ready/)
  assert.equal(data.evidence[1].ageMs, null)
  assert.match(text, /MISSING \[unavailable\] No verified observation/)
  assert.equal(text.split('Observed ').length, 2)
})

test('a clock rollback while another source loads cannot certify a future observation', async () => {
  let clock = epoch
  const pause = Promise.withResolvers()
  const reader = createReader({
    now: () => clock,
    sources: [source('build'), recorded(info('deploy'), async () => pause.promise)],
    topics: {
      build: { label: 'Build', required: ['build'] },
      release: { label: 'Release', required: ['build', 'deploy'] }
    }
  })
  await answer(reader, false, 'build')
  const result = answer(reader)
  clock -= 1
  pause.resolve(pass(clock))
  const data = await result
  assert.equal(data.verdict, 'unknown')
  assert.deepEqual(data.evidence.map(item => item.status), ['invalid', 'pass'])
  assert.deepEqual(data.evidence.map(item => item.ageMs), [null, 0])
})

test('the advertised choices are the only questions that can read evidence', async () => {
  let reads = 0
  const reader = createReader(options([recorded(info('one'), async () => {
    reads++
    return pass()
  })]))
  const { name, annotations, inputSchema } = reader.tool('status')
  assert.equal(name, 'status')
  assert.equal(annotations.readOnlyHint, true)
  assert.equal(annotations.destructiveHint, false)
  assert.deepEqual(inputSchema.required, ['topic'])
  assert.equal(inputSchema.additionalProperties, false)
  assert.deepEqual(inputSchema.properties.topic.enum, ['release'])
  for (const input of [
    null, [], 1, {}, { topic: 1 }, { topic: 'absent' }, { topic: 'constructor' },
    { topic: 'release', refresh: 'false' }, { topic: 'release', url: 'unlisted' }
  ]) {
    const result = await reader.call(input)
    assert.equal(result.isError, true)
    assert.equal(result.structuredContent, undefined)
    assert.doesNotMatch(result.content[0].text, /unlisted/)
  }
  assert.equal(reads, 0)
  assert.equal((await reader.call({ topic: 'release' })).structuredContent.verdict, 'verified')
  assert.equal(reads, 1)
})

test('rejects ambiguous rosters, missing members, invalid deadlines and unusable links at construction', () => {
  const one = source('one')
  const base = options([one])
  for (const timeoutMs of [0, 1.5, 55_001]) assert.throws(() => createReader({ ...base, timeoutMs }))
  for (const update of [
    { id: 'A' }, { label: '\n' }, { owner: '' }, { ttlMs: 0 }, { next: ' ' },
    { url: 'http://example.org' }, { url: 'https://example.org/?a=b' }, { url: 'https://user@example.org' }
  ]) assert.throws(() => createReader(options([{ ...one, ...update }])))
  const roster = Array.from({ length: 129 }, (_, i) => source('s' + i))
  assert.throws(() => createReader(options([one, one])))
  assert.throws(() => createReader(options(roster)), RangeError)
  assert.throws(() => createReader(options(roster.slice(0, 33))))
  assert.throws(() => createReader({ ...base, topics: {} }))
  for (const topic of [
    { required: [] }, { required: ['missing'] }, { required: ['one', 'one'] },
    { match: [['one']] }, { match: [['one', 'one']] }, { match: [['one', 'other']] }
  ]) {
    assert.throws(() => createReader({ ...base, topics: { release: { ...base.topics.release, ...topic } } }))
  }
})

test('countMatched separates passing receipts from checks valid for each reference', async () => {
  const sources = [
    source('main', { ...pass(), subject: 'revision-A' }),
    source('ci', { ...pass(), subject: 'revision-B' }),
    source('lint', { ...pass(), subject: 'revision-A' }),
    source('version', { ...pass(), subject: 'v1' }),
    source('install', { ...pass(), subject: 'v2' }),
    source('docs')
  ]
  const config = options(sources, [['main', 'ci', 'lint'], ['version', 'install']])
  config.topics.history = { ...config.topics.release, label: 'History' }
  config.topics.release.countMatched = true
  config.overviews = { both: { label: 'Both', topics: ['release', 'history'] } }
  const reader = createReader(config)
  const result = await answer(reader)
  assert.equal(result.verdict, 'unknown')
  assert.ok(result.evidence.every(item => item.status === 'pass'))
  assert.deepEqual(result.progress, { passed: 4, total: 6, excluded: ['ci', 'install'] })
  assert.match(result.headline.split('\n')[0], /4\/6 checks passed.*CI.*INSTALL/)
  result.progress.excluded.length = 0
  const both = await answer(reader, false, 'both')
  assert.deepEqual(both.decisions[0].progress.excluded, ['ci', 'install'])
  assert.equal(both.decisions[1].progress, undefined)
  assert.match(both.headline, /Release .*4\/6 checks passed.*\nHistory .*6\/6 checks passed/)
})

test('a stale or missing reference cannot qualify fresh passes, including overlapping groups', async () => {
  for (const ref of [{ ...pass(epoch - 100), subject: 'r' }, pass(), undefined]) {
    const config = options([
      recorded(info('main'), async () => ref),
      source('ci', { ...pass(), subject: 'r' }),
      source('failure', { ...pass(), status: 'fail', subject: 'r' })
    ], [['main', 'ci'], ['main', 'ci', 'failure']])
    config.topics.release.countMatched = true
    const data = await answer(createReader(config))
    assert.deepEqual(data.progress, {
      passed: 0, total: 3, excluded: ref?.status === 'pass' && !ref.subject ? ['main', 'ci'] : ['ci']
    })
    assert.equal(data.verdict, 'blocked')
    assert.match(data.headline.split('\n')[0], /FAILURE \[fail\].*CI/)
  }
  for (const override of [{ countMatched: 'yes' }, { countMatched: true, match: [] }]) {
    const config = options([source('main'), source('ci')], [['main', 'ci']])
    Object.assign(config.topics.release, override)
    assert.throws(() => createReader(config), /Invalid topic/)
  }
})

// Exhaust the two-source verdict table. Every failing pair and identity is printed for replay.
test('fresh failures block even with other gaps, and only matching fresh passes verify', async () => {
  const states = ['pass', 'fail', 'pending', 'partial', 'stale', 'unavailable']
  const make = (id, status, subject) => status === 'unavailable'
    ? recorded(info(id), async () => undefined)
    : source(id, { ...pass(), ...(status === 'stale' ? { at: epoch - 100 } : { status }), subject })
  for (const a of states) for (const b of states) for (const subject of ['rev', 'other', undefined]) {
    const label = JSON.stringify([a, b, subject])
    const group = [['a', 'b']]
    const reader = createReader(options([make('a', a, 'rev'), make('b', b, subject)], group))
    const result = await answer(reader)
    const blocked = [a, b].includes('fail')
    const conflict = subject !== 'rev' || [a, b].includes('unavailable')
    const verified = a === 'pass' && b === 'pass' && !conflict
    assert.equal(result.verdict, blocked ? 'blocked' : verified ? 'verified' : 'unknown', label)
    assert.deepEqual(result.conflicts, conflict ? group : [], label)
    assert.deepEqual(result.evidence.map(e => e.status), [a, b], label)
    assert.ok(result.headline.includes([a, b].filter(x => x === 'pass').length + '/2 checks passed'), label)
    for (const item of result.evidence) {
      assert.equal(item.next, item.status === 'pass' ? undefined : 'check ' + item.id, label)
    }
  }
})

test('a cached answer expires exactly at the producer TTL, including time spent reading peers', async () => {
  let time = epoch
  let reads = 0
  const one = recorded(info('one'), async () => {
    reads++
    return pass()
  })
  const reader = createReader({ ...options([one]), now: () => time })
  const first = await answer(reader)
  time += 99
  assert.equal((await answer(reader)).evidence[0].ageMs, 99)
  assert.equal(reads, 1)
  time++
  const stale = await answer(reader)
  assert.equal(reads, 2)
  assert.equal(stale.verdict, 'unknown')
  assert.equal(stale.evidence[0].observedAt, first.asOf)
  assert.equal(stale.evidence[0].status, 'stale')
  assert.equal(stale.evidence[0].ageMs, 100)
  assert.match(stale.evidence[0].detail, /Last known: ready/)
  time = epoch
  const peer = recorded(info('two'), async () => {
    time += 100
    return pass(time)
  })
  const joined = await answer(createReader({ ...options([one, peer]), now: () => time }))
  assert.deepEqual(joined.evidence.map(e => e.status), ['stale', 'pass'])
})

test('concurrent topics share only active reads in the same reader and retain declared order', async () => {
  const gate = Promise.withResolvers()
  const reads = []
  const sources = ['one', 'two', 'other'].map(id => recorded(info(id), async () => {
    reads.push(id)
    if (id === 'one') await gate.promise
    return pass()
  }))
  const topics = {
    release: { label: 'Release', required: ['one', 'two'] },
    build: { label: 'Build', required: ['one'] }
  }
  const reader = createReader({ now, sources, topics })
  const calls = [answer(reader), answer(reader, true, 'build'), answer(reader)]
  await Promise.resolve()
  assert.deepEqual(reads, ['one', 'two'])
  gate.resolve()
  const [both, single, replay] = await Promise.all(calls)
  assert.deepEqual(both.evidence.map(e => e.id), ['one', 'two'])
  assert.deepEqual(single.evidence.map(e => e.id), ['one'])
  assert.deepEqual(both, replay)
  await answer(createReader({ now, sources, topics }), false, 'build')
  assert.deepEqual(reads, ['one', 'two', 'one'])
})

test('a deadline aborts the source and a late result cannot replace a successful retry', async () => {
  const late = Promise.withResolvers()
  let signal
  const delayed = recorded(info('slow'), async current => {
    if (signal) return pass(epoch - 1)
    signal = current
    return late.promise
  })
  const reader = createReader({ ...options([delayed, source('fast')]), timeoutMs: 10 })
  const result = await answer(reader)
  assert.equal(signal.aborted, true)
  assert.equal(result.verdict, 'unknown')
  assert.deepEqual(result.evidence.map(e => e.status), ['timeout', 'pass'])
  const retry = await answer(reader)
  assert.equal(retry.verdict, 'verified')
  late.resolve({ ...pass(), status: 'fail' })
  await late.promise
  assert.deepEqual(await answer(reader), retry)
})

test('invalid observations never replace prior evidence or disclose raw data', async () => {
  const previous = pass(epoch - 1)
  const writes = []
  const history = { last: () => previous, record: (...args) => writes.push(args) }
  for (const patch of [
    { at: 0 }, { at: epoch + 1 }, { at: epoch - 0.5 }, { status: 'green' },
    { detail: ' ' }, { detail: 'raw\ndata' }, { detail: 'x'.repeat(513) },
    { subject: 'x'.repeat(161) }, { subject: 'hidden\u200b' }
  ]) {
    const reader = createReader({ ...options([source('a', { ...pass(), ...patch })]), history })
    const result = await answer(reader, true)
    assert.equal(result.verdict, 'unknown')
    assert.equal(result.evidence[0].status, 'invalid')
    assert.equal(result.evidence[0].detail, 'Last known: ready')
  }
  assert.deepEqual(writes, [])
  const receipt = { ...pass(), detail: 'x'.repeat(512), subject: 'y'.repeat(160) }
  const reader = createReader({ ...options([source('a', { ...receipt, extra: 'omitted' })]), history })
  assert.equal((await answer(reader, true)).verdict, 'verified')
  assert.deepEqual(writes, [['a', receipt]])
})

test('history read and write faults yield a tool error without exposing store diagnostics', async () => {
  const fail = () => { throw new Error('internal detail') }
  for (const history of [{ last: fail }, { last: () => undefined, record: fail }]) {
    const result = await createReader({ ...options([source('a')]), history }).call({ topic: 'release' })
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /store/)
    assert.doesNotMatch(JSON.stringify(result), /internal detail/)
  }
})

test('seeded refresh histories preserve monotonic receipts and retry every failed refresh', async () => {
  // Each seed starts from an empty reader. A failing message identifies the shortest prefix to replay.
  for (const seed of [7, 29, 20261218, 0x5eed]) {
    let state = seed
    let at = epoch - 90
    let incoming = pass(at)
    let reads = 0
    const reader = createReader(options([recorded(info('a'), async () => {
      reads++
      return incoming
    })]))
    await answer(reader)
    for (let step = 0; step < 64; step++) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0
      const [value, expected] = [
        [pass(at + 1), 'pass'], [pass(at), 'pass'], [pass(at - 1), 'older'],
        [{ ...pass(at), status: 'fail' }, 'conflict'], [{ ...pass(at), subject: 'other' }, 'conflict'],
        [{ ...pass(at), detail: 'changed' }, 'conflict'], [undefined, 'unavailable'], [pass(epoch + 1), 'invalid']
      ][state >>> 29]
      if (value?.at === at + 1) at++
      incoming = value
      const context = 'seed ' + seed + ', step ' + step
      const result = await answer(reader, true)
      assert.equal(result.evidence[0].status, expected, context)
      assert.equal(result.evidence[0].observedAt, new Date(at).toISOString(), context)
      assert.equal(result.verdict, expected === 'pass' ? 'verified' : 'unknown', context)
      const before = reads
      incoming = pass(at)
      assert.equal((await answer(reader)).verdict, 'verified', context)
      assert.equal(reads - before, expected === 'pass' ? 0 : 1, context)
    }
  }
})

test('JSON reads count bytes across chunks and reject broken or oversized documents', async () => {
  const bytes = new TextEncoder().encode('"📦"')
  const limit = 512 * 1024
  const body = extra => new Response(new ReadableStream({
    start(stream) {
      stream.enqueue(new Uint8Array(limit - bytes.length + extra).fill(32))
      for (const byte of bytes) stream.enqueue(Uint8Array.of(byte))
      stream.close()
    }
  }))
  assert.equal(await documentJson(body(0)), '📦')
  await assert.rejects(documentJson(body(1)))
  await assert.rejects(documentJson(new Response(Uint8Array.of(34, 0xff, 34))))
  await assert.rejects(documentJson(new Response(null, { status: 204 })))
  await assert.rejects(documentJson(new Response('private-fragment')), error => {
    assert.doesNotMatch(error.message, /private-fragment/)
    return true
  })
})

test('the registry adapter distinguishes declared commands, missing bins and unreliable replies', async () => {
  const name = '@tools/package'
  const version = '1.0.0-rc.1+build.3'
  const manifest = { name, version, bin: { run: 'cli.mjs' } }
  const read = async (patch, command = 'run', tag = 'next') => {
    let requested
    const get = async (url, signal) => {
      requested = { url, signal }
      return Response.json({ ...manifest, ...patch })
    }
    const registry = npmCommand(info('registry'), get, name, command, tag, now)
    const result = await answer(createReader(options([registry])))
    assert.equal(requested.url, 'https://registry.npmjs.org/@tools%2fpackage/' + tag)
    assert.ok(requested.signal instanceof AbortSignal)
    return result.evidence[0]
  }
  assert.equal((await read({}, 'run', version)).subject, version)
  assert.equal((await read({ bin: 'cli.mjs' }, 'package')).status, 'pass')
  for (const bin of ['cli.mjs', null, [], { run: ' ' }, { run: true }]) {
    assert.equal((await read({ bin })).status, 'fail')
  }
  for (const patch of [
    { name: 'other' }, { version: null }, { version: '01.2.3' },
    { version: '1.2.3-..' }, { version: '1.2.3-01' }, { version: '1.2.3+' + 'a'.repeat(160) }
  ]) {
    assert.equal((await read(patch)).status, 'unavailable', JSON.stringify(patch))
  }
  assert.equal((await read({}, 'run', '1.0.0')).status, 'unavailable')
  for (const args of [['bad name', 'run'], [name, 'bad command'], [name, 'run', 'bad/tag']]) {
    assert.throws(() => npmCommand(info('registry'), async () => Response.json(manifest), ...args))
  }
})

test('a single complete manifest checks the executable and exact dependency pin together', async () => {
  const name = '@tools/package'
  const version = '1.0.0-rc.1'
  const data = { name, version, bin: 'run.js', dependencies: { core: version, floated: 'next' } }
  const manifest = await npmManifest(Response.json(data), name, 'next')
  assert.equal(manifest.integrity, undefined)
  for (const integrity of ['sha512-example', '', ' ', 42, ['invalid']]) {
    const entry = await npmManifest(Response.json({ ...data, dist: { integrity } }), name, version)
    assert.equal(entry.integrity, integrity === 'sha512-example' ? integrity : undefined)
  }
  await assert.rejects(npmManifest(Response.json(data, { headers: { 'Content-Range': 'bytes 0-10/20' } }), name, version))
  const redirected = Response.json(data)
  Object.defineProperty(redirected, 'redirected', { value: true })
  await assert.rejects(npmManifest(redirected, name, version))
  assert.equal(manifest.version, version)
  assert.equal(manifest.declares('package'), true)
  assert.equal(manifest.declares('other'), false)
  assert.equal(manifest.pins('core', version), true)
  assert.equal(manifest.pins('core', '0.0.1'), false)
  assert.equal(manifest.pins('floated', 'next'), false)
  assert.equal(manifest.pins('absent', version), false)
  for (const tag of ['1.0', '1.0.0-rc.2', '0bad']) {
    await assert.rejects(npmManifest(Response.json(data), name, tag), TypeError)
  }
  await assert.rejects(npmManifest(Response.json(data, { status: 206 }), name, version))
})

test('all required commands are checked against one registry response, even across a moving tag', async () => {
  const name = '@tools/package'
  const wanted = ['run', 'runner']
  let calls = 0
  const get = async () => {
    calls++
    return Response.json({ name, version: '2.0.' + calls, bin: calls === 1
      ? { run: 'bin.js', runner: ' ' } : { runner: 'bin.js', run: 'bin.js' } })
  }
  const adapter = npmCommand(info('registry'), get, name, wanted, 'latest', now)
  wanted.pop()
  const first = await adapter.read(new AbortController().signal)
  assert.equal(calls, 1)
  assert.equal(first.status, 'fail')
  assert.equal(first.subject, '2.0.1')
  assert.equal(first.detail, '@tools/package@2.0.1 declares run · lacks runner')
  const second = await adapter.read(new AbortController().signal)
  assert.equal(calls, 2)
  assert.equal(second.status, 'pass')
  assert.equal(second.detail, '@tools/package@2.0.2 declares run, runner')
})

test('string bins expose only the package command and malformed requirements fail before a request', async () => {
  const name = '@tools/package'
  const get = async () => Response.json({ name, version: '1.0.0', bin: 'main.js' })
  const registry = npmCommand(info('registry'), get, name, ['package', 'run'], 'latest', now)
  const row = (await answer(createReader(options([registry])))).evidence[0]
  assert.equal(row.status, 'fail')
  assert.equal(row.detail, '@tools/package@1.0.0 declares package · lacks run')
  for (const bad of [[], ['run', 'run'], ['run', ''], ['run', 'a b'], ['run', 1], Array(2), null, 23]) {
    assert.throws(() => npmCommand(info('registry'), get, name, bad), TypeError)
  }
})

test('a long command list keeps its verdict and version within the receipt budget', async () => {
  const commands = Array.from({ length: 100 }, (_, i) => 'tool-' + i)
  const get = async () => Response.json({ name: 'tools', version: '1.0.0', bin: { 'tool-0': 'main.js' } })
  const registry = npmCommand(info('registry'), get, 'tools', commands, 'latest', now)
  const row = (await answer(createReader(options([registry])))).evidence[0]
  assert.equal(row.status, 'fail')
  assert.equal(row.subject, '1.0.0')
  assert.equal(row.detail, '1/100 required commands declared')
})

test('unused response streams close on missing packages, failed reads and status-only checks', async () => {
  const closed = []
  const reply = status => async () => new Response(new ReadableStream({
    cancel() { closed.push(status) }
  }), { status })
  const reader = createReader(options([
    npmCommand(info('missing'), reply(404), 'tools', 'run', 'latest', now),
    npmCommand(info('offline'), reply(503), 'tools', 'run', 'latest', now),
    endpoint(info('refusal'), reply(401), 401, undefined, now),
    endpoint(info('unexpected'), reply(200), 401, undefined, now)
  ]))
  const result = await answer(reader)
  assert.equal(result.verdict, 'blocked')
  assert.deepEqual(result.evidence.map(e => e.status), ['fail', 'unavailable', 'pass', 'fail'])
  assert.deepEqual(closed.sort(), [200, 401, 404, 503])
})

test('HTTP body checks distinguish invalid content from a missing observation', async () => {
  const ready = data => data.ready === true
  const reader = createReader(options([
    endpoint(info('yes'), async () => Response.json({ ready: true }), 200, ready, now),
    endpoint(info('no'), async () => Response.json({ ready: false }), 200, ready, now),
    endpoint(info('bad'), async () => new Response('private-fragment'), 200, ready, now),
    endpoint(info('down'), async () => { throw new Error('private-fragment') }, 200, ready, now)
  ]))
  const result = await reader.call({ topic: 'release' })
  assert.deepEqual(result.structuredContent.evidence.map(e => e.status), ['pass', 'fail', 'unavailable', 'unavailable'])
  assert.doesNotMatch(JSON.stringify(result), /private-fragment/)
})

test('HTTP checks bind JSON to response headers without echoing provider data', async () => {
  const match = (body, headers) => body.ready && headers.get('x-service') === 'jobs'
  const reply = (service, ready = true) => async () => Response.json({ready}, {
    headers: service ? {'X-Service': service, 'X-Internal': 'private-fragment'} : {}
  })
  const result = await createReader(options([
    endpoint(info('jobs'), reply('jobs'), 200, match, now),
    endpoint(info('other'), reply('private-fragment'), 200, match, now),
    endpoint(info('absent'), reply(), 200, match, now),
    endpoint(info('down'), reply('jobs', false), 200, match, now)
  ])).call({ topic: 'release' })
  assert.deepEqual(result.structuredContent.evidence.map(e => e.status), ['pass', 'fail', 'fail', 'fail'])
  assert.doesNotMatch(JSON.stringify(result), /private-fragment/)
})

test('a failed refresh survives reopening history until the source confirms its last receipt', async () => {
  const receipts = new Map()
  const issues = new Set()
  const history = {
    last: id => receipts.get(id),
    record: (id, value) => receipts.set(id, value),
    blocked: id => issues.has(id),
    markIssue: (id, blocked) => blocked ? issues.add(id) : issues.delete(id)
  }
  let reads = 0
  const read = recorded(info('a'), async () => {
    reads++
    if (reads === 2 || reads === 3) throw new Error('unavailable')
    return pass()
  })
  const reopen = () => createReader({ ...options([read]), history })
  const initial = reopen()
  const first = await answer(initial)
  assert.equal((await answer(initial, true)).verdict, 'unknown')
  assert.equal((await answer(reopen())).evidence[0].status, 'unavailable')
  assert.equal(reads, 3)
  assert.deepEqual(await answer(reopen()), first)
  assert.deepEqual(await answer(reopen()), first)
  assert.equal(reads, 4)
})

test('default clocks date a live observation and expose ownership and provenance in both views', async () => {
  const about = { ...info('service'), ttlMs: 60_000 }
  const service = endpoint(about, async () => new Response(null, { status: 204 }), 204)
  const reader = createReader({
    sources: [service],
    topics: { status: { label: 'Status', required: ['service'] } }
  })
  const before = Date.now()
  const result = await reader.call({ topic: 'status' })
  const { asOf, verdict, evidence: [item] } = result.structuredContent
  assert.equal(verdict, 'verified')
  assert.ok(Date.parse(item.observedAt) >= before)
  assert.ok(Date.parse(asOf) <= Date.now())
  assert.equal(item.ageMs, Date.parse(asOf) - Date.parse(item.observedAt))
  assert.equal(item.owner, about.owner)
  assert.equal(item.url, about.url)
  for (const field of [item.owner, item.url, item.observedAt, item.detail]) {
    assert.ok(result.content[0].text.includes(field), field)
  }
})

test('a slower view cannot contradict an already completed refresh', async () => {
  for (const later of ['fail', 'offline']) {
    const pause = Promise.withResolvers()
    let value = pass(epoch - 1)
    const reader = createReader({
      now,
      sources: [
        recorded(info('revision'), async () => value),
        recorded(info('build'), async () => pause.promise)
      ],
      topics: {
        ci: { label: 'CI', required: ['revision'] },
        release: { label: 'Release', required: ['revision', 'build'] }
      }
    })
    assert.equal((await answer(reader, false, 'ci')).verdict, 'verified')
    const slow = answer(reader)
    value = later === 'fail' ? { ...pass(), status: 'fail' } : undefined
    const fast = await answer(reader, true, 'ci')
    pause.resolve(pass())
    assert.equal((await slow).verdict, fast.verdict)
    assert.notEqual(fast.verdict, 'verified')
  }
})


test('a store without issue persistence cannot revive a pass after a restart', async () => {
  const history = {last: () => pass(), record: () => assert.fail()}
  const reader = createReader({...options([recorded(info('a'),async()=>undefined)]), history})
  assert.equal((await answer(reader)).evidence[0].status, 'unavailable')
})

test('signed-out endpoints must match the expected JSON refusal', async () => {
  const reader = createReader(options([endpoint(info('login'), async()=>Response.json({error:'signed out'},{status:401}),401,x=>x.error==='signed out',now)]))
  assert.equal((await answer(reader)).verdict,'verified')
})

const workflowSpec = { repository: 'example/team', branch: 'main', event: 'push', file: 'ci.yml', steps: ['Build'] }
const run = {
  id: 42, run_attempt: 2, head_branch: 'main', head_sha: 'b'.repeat(40), event: 'push', path: '.github/workflows/ci.yml',
  status: 'queued', conclusion: null, head_repository: { full_name: workflowSpec.repository }
}
const job = {
  run_attempt: 2, run_id: 42, head_sha: run.head_sha, id: 7, status: 'completed', conclusion: 'failure',
  name: 'do not echo', html_url: 'https://host.invalid/', steps: [
    { name: 'Build', conclusion: 'failure' }, { name: 'do not echo', conclusion: 'failure' }
  ]
}
function actions(response, row = run, spec = workflowSpec) {
  const calls = []
  const source = githubWorkflow(info('ci'), async url => {
    calls.push(url)
    if (url.includes('/workflows/')) return Response.json({
      total_count: row ? 1 : 0, workflow_runs: row ? [row] : []
    })
    if (typeof response === 'function') return response()
    return Response.json(response)
  }, spec, now)
  return { calls, reader: createReader(options([source])) }
}

test('an unfinished workflow links the failing job without predicting the overall result', async () => {
  const { reader, calls } = actions({ total_count: 4, jobs: [
    job, { ...job, id: 9, conclusion: 'success' }, { ...job, id: 10, status: 'queued', conclusion: null },
    { ...job, id: 11, conclusion: 'cancelled' }
  ] })
  const result = await answer(reader)
  assert.equal(result.verdict, 'unknown')
  assert.equal(result.evidence[0].status, 'pending')
  assert.equal(result.evidence[0].subject, run.head_sha)
  assert.match(result.headline, /1 passed, 1 failed, 1 open, 1 other · Build failed/)
  assert.ok(result.headline.includes('https://github.com/example/team/actions/runs/42/job/7'))
  assert.doesNotMatch(JSON.stringify(result), /do not echo|host\.invalid/)
  assert.deepEqual(await answer(reader), result)
  assert.deepEqual(calls, [
    'https://api.github.com/repos/example/team/actions/workflows/ci.yml/runs?branch=main&per_page=1&event=push',
    'https://api.github.com/repos/example/team/actions/runs/42/attempts/2/jobs?per_page=50'
  ])
})

test('rank completed failures ahead of status watchers without hiding other failures', async () => {
  const spec = { ...workflowSpec, jobs: ['Watcher', 'Upload', 'Checks'], steps: ['Build', 'Publish'] }
  const page = { total_count: 4, jobs: [
    { ...job, name: 'Watcher' }, { ...job, id: 8, name: 'Checks' },
    { ...job, id: 9 }, { ...job, id: 10, name: 'Upload', steps: [{ name: 'Publish', conclusion: 'failure' }] }
  ] }
  const done = { ...run, status: 'completed', conclusion: 'failure' }
  const original = await answer(actions(page, done, spec).reader)
  assert.match(original.headline, /Build failed · https:.*?job\/7/)
  const result = await answer(actions(page, done, { ...spec, failurePriority: ['Upload', 'Checks'] }).reader)
  assert.equal(result.verdict, original.verdict)
  assert.match(result.headline, /4 failed.*Publish failed · https:.*?job\/10/)
  assert.deepEqual(result.evidence[0].references.map(r => r.url.split('/').pop()), ['10', '8', '7', '9'])
  assert.doesNotMatch(JSON.stringify(result), /do not echo/)
  for (const failurePriority of [['Unreviewed'], ['Upload', 'Upload'], 'Upload']) {
    assert.throws(() => actions(page, done, { ...spec, failurePriority }), /selector/)
  }
})

test('percentage thresholds in long reviewed step names link only exact matches', async () => {
  const label = 'Require 100% coverage'.padEnd(64, 'A')
  const spec = { ...workflowSpec, steps: [label] }
  const read = name => answer(actions({ total_count: 1, jobs: [
    { ...job, steps: [{ name, conclusion: 'failure' }] }
  ] }, run, spec).reader)
  assert.ok((await read(label)).headline.includes(label + ' failed · https://github.com/example/team/actions/runs/42/job/7'))
  for (const name of [label + 'x', label.slice(0, -1)]) {
    assert.ok(!(await read(name)).headline.includes('Require 100%'))
  }
})

test('independent failed steps share the primary job link without inflating the job count', async () => {
  const done = { ...run, status: 'completed', conclusion: 'failure' }
  const step = (name, conclusion = 'failure') => ({ name, status: 'completed', conclusion })
  const primary = { ...job, name: 'Checks', steps: [
    step('Build'), step('do not echo'), step('Verify', 'timed_out'), step('Verify'),
    step('Publish', 'success'), { ...step('Upload'), status: 'in_progress' }
  ] }
  const jobs = [primary, { ...job, id: 8, name: 'Watcher', steps: [step('Report'), step('Upload')] }]
  const spec = { ...workflowSpec, jobs: ['Checks', 'Watcher'], steps: ['Build', 'Verify', 'Publish', 'Upload', 'Report'] }
  const { reader, calls } = actions({ total_count: 2, jobs }, done, spec)
  const result = await answer(reader)
  assert.equal(result.verdict, 'blocked')
  assert.match(result.headline, /2 failed, 0 open, 0 other · Build failed · Verify failed · https:.*job\/7/)
  const [row] = result.evidence
  assert.match(row.detail, /Failed jobs by step — 1 × Build \| 1 × Report$/)
  assert.equal(row.references.length, 2)
  assert.equal(row.references[0].label, 'Failed job · Checks · Build')
  assert.doesNotMatch(JSON.stringify(result), /do not echo|Upload failed|Publish failed/)
  assert.equal(calls.length, 2)
})

test('secondary failure labels yield to existing evidence at the detail limit', async () => {
  const extras = Array.from({ length: 15 }, (_, i) => ('Step' + i).padEnd(64, 'x'))
  const steps = ['Build', ...extras]
  const jobs = [{ ...job, steps: steps.map(name => ({ name, status: 'completed', conclusion: 'failure' })) }]
  const result = await answer(actions({ total_count: 1, jobs }, run, { ...workflowSpec, steps }).reader)
  const [row] = result.evidence
  assert.equal(row.status, 'pending')
  assert.ok(row.detail.length <= 512)
  assert.ok(row.detail.includes('Build failed · ' + extras[0] + ' failed'))
  assert.ok(!row.detail.includes(extras.at(-1)))
  assert.ok(row.detail.endsWith('https://github.com/example/team/actions/runs/42/job/7'))
})

test('groups completed failures once per job under reviewed labels only', async () => {
  const jobs = [
    job,
    { ...job, id: 8, steps: [...job.steps].reverse().concat({ name: 'Tests, lint', conclusion: 'failure' }) },
    { ...job, id: 9, steps: [{ name: 'Tests, lint', conclusion: 'timed_out' }] },
    { ...job, id: 10, steps: [{ name: 'do not echo', conclusion: 'failure' }] },
    { ...job, id: 11, status: 'in_progress', conclusion: null, steps: [
      { name: 'Tests, lint', status: 'completed', conclusion: 'failure' }
    ] }
  ]
  for (const order of [jobs, [...jobs].reverse()]) {
    const { reader, calls } = actions({ total_count: jobs.length, jobs: order }, run, {
      ...workflowSpec, steps: ['Build', 'Tests, lint']
    })
    const result = await answer(reader)
    const [{ detail }] = result.evidence
    assert.match(detail, /4 failed, 1 open/)
    assert.match(detail, /Tests, lint failed · https:\/\/github.com\/example\/team\/actions\/runs\/42\/job\/11/)
    assert.match(detail, /Failed jobs by step — 2 × Build \| 1 × Tests, lint \| 1 × \[unclassified\]$/)
    assert.doesNotMatch(JSON.stringify(result), /do not echo|host\.invalid/)
    assert.equal(calls.length, 2)
    assert.equal(result.verdict, 'unknown')
  }
})

test('keeps a grouped breakdown complete and limited to the inspected jobs', async () => {
  const jobs = Array.from({ length: 50 }, (_, i) => ({ ...job, id: i + 1 }))
  const result = await answer(actions({ total_count: 60, jobs }).reader)
  assert.match(result.evidence[0].detail, /First 50 of 60 .*Failed jobs by step — 50 × Build$/)
  const unnamed = await answer(actions({ total_count: 50, jobs }, run, { ...workflowSpec, steps: [] }).reader)
  assert.doesNotMatch(unnamed.evidence[0].detail, /Failed jobs by step|Build|do not echo/)
  const labels = jobs.map(({ id }) => 'Step ' + id)
  const wide = jobs.map((row, i) => ({ ...row, steps: [{ name: labels[i], conclusion: 'failure' }] }))
  const overflowing = await answer(actions({ total_count: 50, jobs: wide }, run, { ...workflowSpec, steps: labels }).reader)
  assert.doesNotMatch(overflowing.evidence[0].detail, /Failed jobs by step/)
  assert.match(overflowing.evidence[0].detail, /50 failed.*\/job\/1$/)
})

test('separates first job delay from run age and open job waits without adding requests', async () => {
  const initial = { ...run, created_at: '2025-12-31T20:40:00Z', run_attempt: 1 }
  const started = { ...job, run_attempt: 1, started_at: '2025-12-31T22:40:00Z' }
  const waiting = { ...started, status: 'queued', conclusion: null, id: 8,
    created_at: '2025-12-31T22:41:00Z', started_at: '2025-12-31T22:41:00Z', steps: [] }
  const active = { ...started, status: 'in_progress', conclusion: null, id: 9, started_at: '2025-12-31T23:05:00Z' }
  const read = async (jobs, row = initial) => {
    const { reader, calls } = actions({ total_count: jobs.length, jobs }, row)
    const result = await answer(reader)
    assert.equal(calls.length, 2)
    assert.equal(result.verdict, 'unknown')
    return result.evidence[0].references?.find(r => r.label.startsWith('Workflow age'))
  }
  for (const jobs of [[waiting, started, active], [active, started, waiting]]) {
    assert.deepEqual(await read(jobs), {
      label: 'Workflow age · 200 min · First job after 120 min · Oldest queued job 79 min',
      url: 'https://github.com/example/team/actions/runs/42/attempts/1'
    })
  }
  assert.equal((await read([])).label, 'Workflow age · 200 min')
  assert.equal((await read([waiting])).label, 'Workflow age · 200 min · Oldest queued job 79 min')
  const missing = { ...waiting, id: 10, created_at: null }
  assert.equal((await read([missing, waiting])).label, 'Workflow age · 200 min')
  const cancelled = { ...started, conclusion: 'cancelled' }
  assert.equal((await read([cancelled, active])).label, 'Workflow age · 200 min')
  // GitHub reports a job killed by its watchdog as cancelled even after setup ran.
  const setup = { status: 'completed', conclusion: 'success', started_at: '2025-12-31T22:40:01Z' }
  const stopped = { ...cancelled, completed_at: '2025-12-31T23:58:00Z', steps: [setup] }
  assert.equal((await read([stopped, active])).label, 'Workflow age · 200 min · First job after 120 min')
  const empty = { ...cancelled, id: 11, created_at: started.started_at, steps: [] }
  const later = { ...started, started_at: '2025-12-31T22:40:59Z' }
  assert.equal((await read([empty, later])).label, 'Workflow age · 200 min · First job after 120 min')
  assert.equal((await read([empty])).label, 'Workflow age · 200 min')
  assert.equal((await read([empty, active])).label, 'Workflow age · 200 min')
  assert.equal((await read([{ ...empty, created_at: null }, later])).label, 'Workflow age · 200 min')
  for (const patch of [
    { conclusion: 'skipped' }, { status: 'queued' }, { started_at: '2025-12-31T22:39:59Z' },
    { started_at: '2025-12-31T23:58:01Z' }, { started_at: 'invalid' }
  ]) {
    assert.equal((await read([{ ...stopped, steps: [{ ...setup, ...patch }] }, active])).label, 'Workflow age · 200 min')
  }
  for (const started_at of [null, '2025-12-31T20:39:00Z', '2026-01-01T00:00:01Z', 'private text']) {
    assert.equal((await read([{ ...started, started_at }, active])).label, 'Workflow age · 200 min')
  }
  for (const created_at of [undefined, '2026-01-01T00:00:01Z', '2025-02-30T23:00:00Z', 'private text']) {
    assert.equal(await read([], { ...initial, created_at }), undefined)
  }
  assert.equal(await read([job], { ...initial, run_attempt: 2 }), undefined)
  const partial = Array.from({ length: 50 }, (_, i) => ({ ...started, id: i + 1, conclusion: 'success' }))
  const result = await answer(actions({ total_count: 51, jobs: partial }, initial).reader)
  assert.doesNotMatch(JSON.stringify(result), /First job after|Oldest queued job/)
})

test('a queued run can have active jobs, with the oldest observed start per named step', async () => {
  const active = (id, started_at) => ({
    ...job, id, conclusion: null, status: 'in_progress',
    steps: [{ name: 'Build', status: 'in_progress', conclusion: null, started_at }]
  })
  const jobs = [
    active(7, '2025-12-31T23:59:59Z'), active(8, '2025-12-31T22:45:00Z'),
    { ...job, id: 9, status: 'queued', conclusion: null }, { ...job, id: 10, status: 'waiting', conclusion: null },
    { ...job, id: 11, status: 'pending', conclusion: null }, { ...job, id: 12, conclusion: 'success' }
  ]
  for (const order of [jobs, [...jobs].reverse()]) {
    const { reader, calls } = actions({ total_count: jobs.length, jobs: order })
    const result = await answer(reader)
    const [{ status, detail }] = result.evidence
    assert.equal(status, 'pending')
    assert.match(detail, /queued · Open jobs 2 running, 1 queued, 2 waiting or pending · 6 jobs · 1 passed, 0 failed, 5 open, 0 other/)
    assert.match(detail, /Build running since 2025-12-31T22:45:00Z \(75 min\)/)
    assert.doesNotMatch(detail, /23:59|do not echo|host\.invalid/)
    assert.equal(calls.length, 2)
    assert.equal(result.verdict, 'unknown')
  }
})

test('missing, invalid, future or undisclosed step times never leak or imply an elapsed interval', async () => {
  for (const started_at of [undefined, null, 1, '2025-02-31T10:10:00Z', '2026-01-01T00:00:01Z',
    '2025-12-30T10:10:10Z private', '2025-12-30', '2025-12-30T10:10:10Z\n']) {
    const steps = [
      { name: 'Build', status: 'in_progress', started_at },
      { name: 'do not echo', status: 'in_progress', started_at: '2025-12-15T20:20:20Z' }
    ]
    const result = await answer(actions({ total_count: 1, jobs: [
      { ...job, status: 'in_progress', conclusion: null, steps }
    ] }).reader)
    assert.match(result.headline, /Build running/)
    assert.doesNotMatch(result.headline, /since |private|do not echo|2025-|2026-/)
  }
})

test('step timing never displaces job failure links and does not cross jobs', async () => {
  const active = { ...job, id: 8, conclusion: null, status: 'in_progress',
    steps: [{ name: 'Build', status: 'in_progress', started_at: '2025-12-31T22:45:00Z' }] }
  const result = await answer(actions({ total_count: 2, jobs: [active, job] }).reader)
  assert.match(result.headline, /Build failed · https:\/\/github.com\/example\/team\/actions\/runs\/42\/job\/7/)
  assert.doesNotMatch(result.headline, /Build running|since /)
})

test('a failed step is visible before its job ends without predicting the verdict', async () => {
  const open = { ...job, status: 'in_progress', conclusion: null }
  const spec = { ...workflowSpec, steps: ['Compile', 'Test', 'Changelog'] }
  const running = { ...run, status: 'in_progress' }
  const page = { total_count: 2, jobs: [
    { ...open, id: 9, steps: [{ name: 'Compile', status: 'in_progress' }, { name: 'Test', status: 'in_progress' }] },
    { ...open, steps: [
      { name: 'Changelog', status: 'completed', conclusion: 'failure' },
      { name: 'Test', status: 'in_progress', conclusion: null },
      { name: 'do not echo', status: 'completed', conclusion: 'failure' }
    ] }
  ] }
  const result = await answer(actions(page, running, spec).reader)
  assert.equal(result.verdict, 'unknown')
  assert.equal(result.evidence[0].status, 'pending')
  assert.doesNotMatch(result.headline, /Compile running/)
  assert.match(result.headline, /0 failed, 2 open, 0 other · Changelog failed · Test running · https:/)
  assert.match(result.headline, /runs\/42\/job\/7/)
  assert.doesNotMatch(JSON.stringify(result), /do not echo|host\.invalid/)
})

test('completed and open failures stay attached to their own job links in either order', async () => {
  const open = { ...job, id: 8, status: 'in_progress', conclusion: null, steps: [
    { name: 'Changelog', status: 'completed', conclusion: 'failure' }
  ] }
  for (const jobs of [[open, job], [job, open]]) {
    const result = await answer(actions({ total_count: 2, jobs }, run, { ...workflowSpec, steps: ['Build', 'Changelog'] }).reader)
    assert.match(result.headline, /1 failed, 1 open, 0 other · Build failed · https:\/\/github.com\/example\/team\/actions\/runs\/42\/job\/7 · Changelog failed · https:\/\/github.com\/example\/team\/actions\/runs\/42\/job\/8/)
    assert.equal(result.verdict, 'unknown')
    assert.doesNotMatch(JSON.stringify(result), /do not echo/)
  }
})

test('the detail limit never separates a failure label from its job link', async () => {
  const repository = 'a'.repeat(39) + '/' + 'b'.repeat(100)
  const active = { ...run, head_repository: { full_name: repository } }
  const label = 'C'.repeat(48)
  const open = { ...job, id: 8, status: 'in_progress', conclusion: null, steps: [
    { name: label, status: 'completed', conclusion: 'failure' }
  ] }
  const spec = { ...workflowSpec, repository, steps: ['Build', label] }
  const result = await answer(actions({ total_count: 2, jobs: [job, open] }, active, spec).reader)
  const detail = result.evidence[0].detail
  assert.ok(detail.length <= 512)
  assert.ok(detail.endsWith('Build failed · https://github.com/' + repository + '/actions/runs/42/job/7'))
  assert.ok(!detail.includes(label))
})

test('open job step failures need a completed step and never leak remote labels', async () => {
  const open = { ...job, status: 'in_progress', conclusion: null }
  const step = { name: 'do not echo', status: 'completed', conclusion: 'failure' }
  const read = async fields => answer(actions({ total_count: 1, jobs: [{ ...open, steps: [step], ...fields }] }).reader)
  const hidden = await read({})
  assert.match(hidden.headline, /Step failed in open job.*runs\/42\/job\/7/)
  assert.doesNotMatch(JSON.stringify(hidden), /do not echo|host\.invalid/)
  for (const fields of [
    { status: 'queued' }, { status: 'completed', conclusion: 'success' }, { run_attempt: 1 },
    { steps: [{ ...step, name: 'Build', status: 'in_progress' }] },
    { steps: [{ ...step, name: 'Build', status: 'queued' }] }
  ]) {
    const result = await read(fields)
    assert.doesNotMatch(result.headline, /Step failed|Build failed|Build running|\/job\/7/)
  }
})

test('foreign, duplicate, incomplete and previous-attempt jobs cannot change the run verdict', async () => {
  for (const page of [
    ...[{ run_attempt: 1 }, { head_sha: 'c'.repeat(40) }, { run_id: 41 }, { id: -1 }, { status: 'unknown' },
      { conclusion: 'private-provider-text' }].map(fields => ({ total_count: 1, jobs: [{ ...job, ...fields }] })),
    { total_count: 2, jobs: [job, job] }, { total_count: 2, jobs: [job] }, {}, null
  ]) {
    const result = await answer(actions(page).reader)
    assert.equal(result.verdict, 'unknown')
    assert.match(result.headline, /Job detail unavailable/)
    assert.doesNotMatch(JSON.stringify(result), /private-provider-text|\/job\/7/)
  }
  const outage = () => { throw Error('private-provider-text') }
  const result = await answer(actions(outage, { ...run, status: 'completed', conclusion: 'failure' }).reader)
  assert.equal(result.verdict, 'blocked')
  assert.match(result.headline, /Job detail unavailable/)
  assert.doesNotMatch(JSON.stringify(result), /private-provider-text/)
})

test('no jobs, truncated pages, cancelled runs and all-green jobs cannot qualify an open workflow', async () => {
  const jobs = Array.from({ length: 50 }, (_, i) => ({ ...job, id: i + 1, conclusion: 'success' }))
  const result = await answer(actions({ total_count: 51, jobs }).reader)
  assert.match(result.headline, /First 50 of 51/)
  assert.equal(result.verdict, 'unknown')
  assert.match((await answer(actions({ total_count: 0, jobs: [] }).reader)).headline, /No jobs reported/)
  for (const conclusion of ['cancelled', 'skipped', 'neutral', 'success', null]) {
    const { reader, calls } = actions(null, { ...run, status: 'completed', conclusion })
    assert.equal((await answer(reader)).verdict, conclusion === 'success' ? 'verified' : 'unknown')
    assert.equal(calls.length, 1)
  }
})

test('workflow selection is fixed by the host and an empty queue has no release identity', async () => {
  for (const invalid of [{ repository: '../example' }, { file: '../other.yml' }, { branch: 'main?other' },
    { event: 'pull_request' }, { activity: 'all' }, { steps: ['bad\nlabel'] }, { steps: ['bad | label'] }, { steps: ['A'.repeat(65)] }]) {
    assert.throws(() => actions(null, run, { ...workflowSpec, ...invalid }))
  }
  for (const row of [null, { ...run, head_branch: 'other' }, { ...run, head_repository: {} },
    { ...run, event: 'pull_request' }, { ...run, path: 'other' }, { ...run, id: '42' }]) {
    const { reader, calls } = actions(null, row)
    assert.equal((await answer(reader)).evidence[0].status, 'unavailable')
    assert.equal(calls.length, 1)
  }
  const { reader, calls } = actions(null, null, { ...workflowSpec, activity: 'in_progress' })
  const [empty] = (await answer(reader)).evidence
  assert.equal(empty.subject, undefined)
  assert.match(empty.detail, /No runs in progress/)
  assert.ok(calls[0].endsWith('&status=in_progress'))
})

test('an advisory failure on the open attempt is superseded by the final workflow outcome', async () => {
  let done = false, at = epoch
  const clock = () => at
  const spec = { ...workflowSpec, activity: 'queued' }
  const active = actions({ total_count: 1, jobs: [{
    ...job, status: 'in_progress', conclusion: null, steps: [{ name: 'Build', status: 'in_progress' }]
  }] }, run, spec)
  assert.match((await answer(active.reader)).headline, /Build running/)
  const source = githubWorkflow(info('ci'), async url => {
    if (url.includes('/workflows/')) {
      return Response.json({ workflow_runs: [done ? { ...run, status: 'completed', conclusion: 'success' } : run] })
    }
    return Response.json({ total_count: 1, jobs: [job] })
  }, workflowSpec, clock)
  const reader = createReader({ ...options([source]), now: clock })
  assert.match((await answer(reader)).headline, /pending.*1 failed/)
  done = true
  at++
  const final = await answer(reader, true)
  assert.equal(final.verdict, 'verified')
  assert.doesNotMatch(JSON.stringify(final), /1 failed/)
})

test('no queued runs cannot certify a matching revision', async () => {
  const empty = githubWorkflow(info('queue'), async () => Response.json({ total_count: 0, workflow_runs: [] }),
    { ...workflowSpec, activity: 'queued' }, now)
  const main = source('main', { ...pass(), subject: run.head_sha })
  const reader = createReader(options([main, empty], [['main', 'queue']]))
  assert.equal((await answer(reader)).verdict, 'unknown')
})

test('a job timeout preserves a completed failure and a caller cancellation stops the read', async () => {
  let cancellations = 0
  const source = githubWorkflow(info('ci'), async (url, signal) => {
    if (url.includes('/workflows/')) {
      return Response.json({ workflow_runs: [{ ...run, status: 'completed', conclusion: 'failure' }] })
    }
    return new Promise((_, reject) => {
      signal.addEventListener('abort', () => { cancellations++; reject(Error('cancelled')) }, { once: true })
    })
  }, workflowSpec, now)
  const result = await answer(createReader(options([source])))
  assert.equal(result.verdict, 'blocked')
  assert.match(result.headline, /Job detail unavailable/)
  const expired = await answer(createReader({ ...options([source]), timeoutMs: 30 }))
  assert.equal(expired.evidence[0].status, 'timeout')
  assert.equal(cancellations, 2)
})

test('the newest matching run discloses the queue size and labels a single job', async () => {
  const source = githubWorkflow(info('ci'), async url => Response.json(url.includes('/workflows/')
    ? { total_count: 4, workflow_runs: [run] } : { total_count: 1, jobs: [job] }),
  { ...workflowSpec, activity: 'queued' }, now)
  const result = await answer(createReader(options([source])))
  assert.match(result.headline, /Newest of 4 matching runs · 1 job · 0 passed, 1 failed/)
})

test('optional jobs use spare time without spending the default reader deadline', async t => {
  const timeout = t.mock.method(AbortSignal, 'timeout')
  for (const [elapsed, expected] of [[250, 4000], [3500, 4000], [4150, 3350], [5499, 2001]]) {
    let time = epoch
    const clock = () => time
    const source = githubWorkflow(info('ci'), async url => {
      if (url.includes('/workflows/')) {
        time += elapsed
        return Response.json({ workflow_runs: [run] })
      }
      return Response.json({ total_count: 1, jobs: [job] })
    }, workflowSpec, clock)
    const result = await answer(createReader({ ...options([source]), now: clock }))
    assert.match(result.headline, /1 failed/)
    assert.equal(timeout.mock.calls.at(-1).arguments[0], expected)
  }
})

test('a slow initial response keeps a confirmed failure instead of starting optional diagnostics', async () => {
  let calls = 0, time = epoch
  const clock = () => time
  const source = githubWorkflow(info('ci'), async () => {
    calls++
    time += 5500
    return Response.json({ workflow_runs: [{ ...run, status: 'completed', conclusion: 'failure' }] })
  }, workflowSpec, clock)
  const result = await answer(createReader({ ...options([source]), now: clock }))
  assert.equal(result.verdict, 'blocked')
  assert.match(result.headline, /Job detail unavailable/)
  assert.equal(calls, 1)
})

test('an overview shares one read and timestamp, with independent decisions and identity checks', async () => {
  let reads = 0
  const shared = recorded(info('shared'), async () => {
    reads++
    return { ...pass(), subject: 'one' }
  })
  const reader = createReader({
    now, sources: [shared, source('other', { ...pass(), subject: 'two' }),
      source('bad', { ...pass(), status: 'fail' }), source('old', pass(epoch - 100))],
    topics: {
      preview: { label: 'Preview', required: ['shared'] },
      release: { label: 'Release', required: ['shared', 'other'], match: [['shared', 'other']] },
      health: { label: 'Health', required: ['shared', 'bad'] },
      pilot: { label: 'Pilot', required: ['old'] }
    },
    overviews: { launch: { label: 'What can ship?', topics: ['preview', 'release', 'health', 'pilot'] } }
  })
  assert.ok(reader.tool('state').inputSchema.properties.topic.enum.includes('launch'))
  const response = await reader.call({ topic: 'launch', refresh: true })
  assert.equal(reads, 1)
  const data = response.structuredContent
  assert.equal(data.verdict, undefined)
  assert.equal(data.asOf, new Date(epoch).toISOString())
  assert.deepEqual(data.decisions.map(d => [d.topic, d.verdict]), [
    ['preview', 'verified'], ['release', 'unknown'], ['health', 'blocked'], ['pilot', 'unknown']
  ])
  assert.deepEqual(data.evidence.map(row => row.id), ['shared', 'other', 'bad', 'old'])
  assert.equal(data.evidence[3].status, 'stale')
  assert.match(response.content[0].text, /release identity missing or different: shared, other/)
  assert.equal(response.content[0].text.split('https://example.org/shared').length, 2)
  data.decisions[1].required.pop()
  data.decisions[1].conflicts[0].pop()
  assert.equal((await answer(reader)).verdict, 'unknown')
  assert.equal(reads, 1)
})

test('a short answer explains unresolved comparisons and prioritizes fresh failures over gaps', async () => {
  const build = source('build', { ...pass(), subject: 'revision-one' })
  const main = source('main', { ...pass(), subject: 'revision-two' })
  const missing = source('test')
  const unknown = source('pending', { ...pass(), status: 'pending' })
  const failed = source('failed', { ...pass(), status: 'fail' })
  const reader = createReader({
    now, sources: [build, main, missing, unknown, failed],
    topics: {
      versions: { label: 'Versions', required: ['build', 'main'], match: [['build', 'main']] },
      subject: { label: 'Subject', required: ['build', 'main', 'test'], match: [['build', 'main', 'test']] },
      incomplete: { label: 'Incomplete', required: ['pending', 'build'] },
      service: { label: 'Service', required: ['pending', 'build', 'failed'], match: [['build', 'pending']] },
      green: { label: 'Green', required: ['main'] }
    },
    overviews: { launch: { label: 'Launch', topics: ['versions', 'subject', 'incomplete', 'service', 'green'] } }
  })
  const data = await answer(reader, true, 'launch')
  assert.deepEqual(data.headline.split('\n'), [
    'Launch',
    'Versions — unknown (2/2 checks passed) · BUILD and MAIN report different identifiers',
    'Subject — unknown (3/3 checks passed) · TEST has no identifier',
    'Incomplete — unknown (1/2 checks passed) · PENDING [pending]',
    'Service — blocked (1/3 checks passed) · FAILED [fail], PENDING [pending]',
    'Green — verified (1/1 checks passed)'
  ])
  for (const decision of data.decisions) {
    const single = await answer(reader, false, decision.topic)
    assert.equal(single.headline, decision.headline)
    assert.ok(data.headline.includes(single.headline.split('\n')[0]))
  }
  assert.doesNotMatch(data.headline, /revision-one|revision-two/)
  const late = source('late', { ...pass(), at: epoch - 100, subject: 'old' })
  const many = await answer(createReader(options([unknown, failed, late, build])))
  assert.equal(many.headline.split('\n')[0],
    'Release — blocked (1/4 checks passed) · FAILED [fail], PENDING [pending] (+1 more)')
  assert.match(many.headline, /LATE \[stale\]/)
  const copy = source('copy', { ...pass(), subject: 'revision-one' })
  const three = await answer(createReader(options([build, copy, main], [['build', 'copy', 'main']])))
  assert.match(three.headline.split('\n')[0], /BUILD and MAIN report different identifiers/)
})

test('overviews cannot introduce an unknown topic, nested question, duplicate, collision or unbounded reads', () => {
  const base = { ...options([source('a')]), topics: {
    first: { label: 'First', required: ['a'] }, second: { label: 'Second', required: ['a'] }
  } }
  for (const topics of [[], ['first'], ['first', 'second', 'first'], ['first', 'other'], ['first', 'view']]) {
    assert.throws(() => createReader({ ...base, overviews: { view: { label: 'Overview', topics } } }))
  }
  assert.throws(() => createReader({ ...base, overviews: { first: { label: 'Overview', topics: ['first', 'second'] } } }))
  const sources = Array.from({ length: 41 }, (_, i) => source('item' + i))
  const ids = sources.map(s => s.id)
  assert.throws(() => createReader({
    sources, topics: { a: { label: 'A', required: ids.slice(0, 33) } }
  }), /Invalid topic/)
  assert.throws(() => createReader({
    sources, topics: { a: { label: 'A', required: ids.slice(0, 32) }, b: { label: 'B', required: ids.slice(32) } },
    overviews: { view: { label: 'Overview', topics: ['a', 'b'] } }
  }), /Too many overview sources/)
})

test('every observed failed job has its own link, with only reviewed names and verified job IDs', async () => {
  const name = 'package tests 2/9 (windows-latest)'
  const open = { ...job, id: 10, name, status: 'in_progress', conclusion: null,
    steps: [{ name: 'Build', status: 'completed', conclusion: 'failure' }] }
  const jobs = [open, job, { ...job, id: 8, name, steps: [] }, { ...open, id: 11, name: name + ' do not echo' },
    { ...job, id: 12, conclusion: 'success' }]
  const { reader, calls } = actions({ total_count: jobs.length, jobs }, run, { ...workflowSpec, jobs: [name] })
  const first = await reader.call({ topic: 'release' })
  const link = (id, label) => ({ label, url: 'https://github.com/example/team/actions/runs/42/job/' + id })
  const expected = [
    link(7, 'Failed job · Build'), link(8, 'Failed job · ' + name),
    link(10, 'Failed step in open job · ' + name + ' · Build'), link(11, 'Failed step in open job · Build')
  ]
  assert.deepEqual(first.structuredContent.evidence[0].references, expected)
  assert.equal(first.structuredContent.verdict, 'unknown')
  for (const { label, url } of expected) assert.ok(first.content[0].text.includes(label + ' · ' + url))
  assert.doesNotMatch(JSON.stringify(first), /host\.invalid|do not echo|job\/12/)
  first.structuredContent.evidence[0].references[0].label = 'mutated'
  assert.deepEqual((await answer(reader)).evidence[0].references, expected)
  assert.equal(calls.length, 2)
  for (const bad of [{ jobs: name }, { steps: 'Build' }, { jobs: [7] }, { jobs: null }]) {
    assert.throws(() => actions({}, run, { ...workflowSpec, ...bad }), /Invalid workflow selector/)
  }
  assert.throws(() => actions({}, run, { ...workflowSpec, jobs: ['bad\nname'] }), /Invalid workflow selector/)
})

test('job links cover only the checked page and vanish on a failed refresh', async () => {
  const jobs = Array.from({ length: 50 }, (_, i) => ({ ...job, id: i + 1 }))
  let valid = true
  const { reader } = actions(() => Response.json({ total_count: 51, jobs: valid ? jobs : [job] }))
  const result = await answer(reader)
  assert.match(result.headline, /First 50 of 51/)
  assert.equal(result.evidence[0].references.length, 50)
  valid = false
  const refresh = await answer(reader, true)
  assert.equal(refresh.evidence[0].status, 'conflict')
  assert.equal(refresh.evidence[0].references, undefined)
})

test('projected references stay on the source origin and are compared and copied through history', async () => {
  const ref = { label: 'Proof', path: '/a/b', raw: 'do not echo' }
  let item = { ...pass(), references: [ref] }
  let stored
  const history = { last: () => stored, record: (_, value) => { stored = value } }
  const reader = createReader({ ...options([recorded(info('one'), async () => item)]), history })
  const first = await answer(reader)
  assert.deepEqual(first.evidence[0].references, [{ label: 'Proof', url: 'https://example.org/a/b' }])
  assert.doesNotMatch(JSON.stringify([stored, first]), /do not echo/)
  ref.path = '/different'
  assert.equal((await answer(reader, true)).evidence[0].status, 'conflict')
  for (const refs of [null, [], [null], [ref, ref], Array(2), Array.from({ length: 51 }, (_, i) => ({ ...ref, path: '/' + i })),
    ...['//host.invalid', '/a?x=1', '/a/../b', '/%0a', '/bad\npath', 'https://host.invalid'].map(path => [{ ...ref, path }])]) {
    item = { ...pass(), references: refs }
    assert.equal((await answer(reader, true)).evidence[0].status, 'invalid')
  }
  assert.equal(stored.references[0].path, '/a/b')
})

test('refreshing the same attempt upgrades a prior receipt without links using the new observation time', async () => {
  const row = { ...run, status: 'completed', conclusion: 'failure' }
  const page = { total_count: 1, jobs: [job] }
  const prior = (await answer(actions(page, row).reader)).evidence[0]
  let stored = { at: epoch - 1, status: 'fail', detail: prior.detail, subject: prior.subject }
  const history = { last: () => stored, record: (_, value) => { stored = value },
    blocked: () => false, markIssue: () => {} }
  const adapter = githubWorkflow(info('ci'), async url => Response.json(
    url.includes('/workflows/') ? { workflow_runs: [row] } : page
  ), workflowSpec, now)
  const reader = createReader({ ...options([adapter]), history })
  assert.equal((await answer(reader)).evidence[0].references, undefined)
  const fresh = await answer(reader, true)
  assert.equal(fresh.verdict, 'blocked')
  assert.deepEqual(fresh.evidence[0].references, prior.references)
  assert.equal(stored.at, epoch)
})

const active = { ...run, status: 'in_progress' }
const earlier = { ...active, id: 41, run_attempt: 3, head_sha: 'a'.repeat(40) }
function concurrentRuns(rows, total, lookup, limit = 2) {
  const calls = []
  const source = githubWorkflow(info('ci'), async (url, signal) => {
    calls.push(url)
    if (url.includes('/workflows/')) return Response.json({ total_count: total, workflow_runs: rows })
    return lookup(url, signal)
  }, { ...workflowSpec, activity: 'in_progress', activityLimit: limit }, now)
  return { calls, reader: createReader(options([source])) }
}

test('other active attempts keep their own SHA, timing and links separate from the newest failure', async () => {
  const { reader, calls } = concurrentRuns([active, earlier], 9, async url => {
    if (url.includes('/42/attempts/2/')) return Response.json({ total_count: 1, jobs: [job] })
    return Response.json({ total_count: 1, jobs: [{
      ...job, run_id: 41, run_attempt: 3, head_sha: earlier.head_sha, status: 'in_progress', conclusion: null,
      steps: [{ name: 'Build', status: 'in_progress', started_at: '2025-12-31T23:45:00Z', conclusion: null }]
    }] })
  })
  const result = await answer(reader)
  assert.equal(result.verdict, 'unknown')
  const [row] = result.evidence
  assert.equal(row.subject, active.head_sha)
  assert.match(row.detail, /Newest of 9 matching runs .*Build failed/)
  assert.doesNotMatch(row.detail, /15 min/)
  assert.deepEqual(row.references, [
    { label: 'Failed job · Build', url: 'https://github.com/example/team/actions/runs/42/job/7' },
    { label: 'Also running · aaaaaaaaaa · Build running since 2025-12-31T23:45:00Z (15 min)',
      url: 'https://github.com/example/team/actions/runs/41/attempts/3' }
  ])
  assert.match(calls[0], /per_page=2&event=push&status=in_progress$/)
  assert.ok(calls[2].endsWith('/runs/41/attempts/3/jobs?per_page=50'))
  assert.deepEqual(await answer(reader), result)
  assert.equal(calls.length, 3)
  assert.doesNotMatch(JSON.stringify(result), /host\.invalid|do not echo/)
})

test('parallel job reads share a deadline and a missing sibling page cannot erase primary evidence', async () => {
  for (const wrong of [true, false]) {
    const signals = []
    let resume
    const pending = new Promise(resolve => { resume = resolve })
    const { reader } = concurrentRuns([active, earlier], 2, async (url, signal) => {
      signals.push(signal)
      if (url.includes('/42/')) return pending
      resume(Response.json({ total_count: 1, jobs: [job] }))
      if (wrong) return Response.json({ total_count: 1, jobs: [job] })
      throw new Error('do not echo')
    })
    const result = await answer(reader)
    assert.equal(signals.length, 2)
    assert.equal(signals[0], signals[1])
    assert.match(result.headline, /Build failed/)
    assert.equal(result.evidence[0].references[1].label, 'Also running · aaaaaaaaaa · Job detail unavailable')
    assert.doesNotMatch(JSON.stringify(result), /do not echo/)
  }
})

test('a bounded activity list validates every identity before any job request', async () => {
  for (const activityLimit of [0, 1.5, 6, '2', null]) {
    assert.throws(() => concurrentRuns([], 0, null, activityLimit), /Invalid workflow selector/)
  }
  assert.throws(() => actions({}, run, { ...workflowSpec, activityLimit: 3 }), /Invalid workflow selector/)
  for (const invalid of [active, null, { ...earlier, run_attempt: 0 }, { ...earlier, head_repository: {} },
    { ...earlier, head_branch: 'other' }, { ...earlier, status: 'queued' }, { ...earlier, conclusion: 'success' }]) {
    const { reader, calls } = concurrentRuns([active, invalid], 2, null)
    assert.equal((await answer(reader)).evidence[0].status, 'unavailable')
    assert.equal(calls.length, 1)
  }
  for (const [rows, total] of [[[active], 2], [[active, earlier], 1], [[active, earlier], 0]]) {
    const { reader, calls } = concurrentRuns(rows, total, null)
    assert.equal((await answer(reader)).evidence[0].status, 'unavailable')
    assert.equal(calls.length, 1)
  }
})

test('a full page of failures has priority over extra workflow links', async () => {
  const { reader } = concurrentRuns([active, earlier], 2, async url => {
    const jobs = url.includes('/42/') ? Array.from({ length: 50 }, (_, i) => ({ ...job, id: i + 1 })) : []
    return Response.json({ total_count: jobs.length, jobs })
  })
  const [row] = (await answer(reader)).evidence
  assert.equal(row.status, 'pending')
  assert.equal(row.references.length, 50)
  assert.ok(row.references.every(ref => ref.url.includes('/runs/42/job/')))
  assert.match(row.detail, /Newest of 2 matching runs/)
})

test('queued attempts preserve order and report partial job coverage without exposing unapproved labels', async () => {
  const rows = [run, { ...earlier, status: 'queued' }, { ...run, id: 40 }]
  const source = githubWorkflow(info('ci'), async url => {
    if (url.includes('/workflows/')) return Response.json({ total_count: 3, workflow_runs: rows })
    const jobs = url.includes('/41/') ? Array.from({ length: 50 }, (_, i) => ({
      ...job, id: i + 1, run_id: 41, run_attempt: 3, head_sha: earlier.head_sha, conclusion: 'success'
    })) : []
    return Response.json({ total_count: jobs.length ? 53 : 0, jobs })
  }, { ...workflowSpec, activity: 'queued', activityLimit: 5 }, now)
  const [row] = (await answer(createReader(options([source])))).evidence
  assert.equal(row.references.length, 2)
  assert.match(row.references[0].label, /^Also queued · a{10} · First 50 of 53/)
  assert.match(row.references[1].label, /^Also queued · b{10} · No jobs reported$/)
  assert.doesNotMatch(JSON.stringify(row), /host\.invalid|do not echo/)
})

test('longest approved step fits a sibling link and a later refresh drops completed siblings', async () => {
  const label = 'x'.repeat(64)
  let at = epoch
  const source = githubWorkflow(info('ci'), async url => {
    const rows = at === epoch ? [active, earlier] : [active]
    if (url.includes('/workflows/')) return Response.json({ total_count: rows.length, workflow_runs: rows })
    if (url.includes('/42/')) return Response.json({ total_count: 0, jobs: [] })
    return Response.json({ total_count: 1, jobs: [{
      ...job, run_id: 41, run_attempt: 3, head_sha: earlier.head_sha, name: label, status: 'in_progress', conclusion: null,
      steps: [{ name: label, status: 'in_progress', started_at: '2000-01-01T00:00:00Z', conclusion: null }]
    }] })
  }, { ...workflowSpec, jobs: [label], steps: [label], activity: 'in_progress', activityLimit: 5 }, () => at)
  const reader = createReader({ ...options([source]), now: () => at })
  const [row] = (await answer(reader)).evidence
  const [reference] = row.references
  assert.match(reference.label, /x{64} running since 2000-01-01/)
  assert.ok(reference.label.length <= 160)
  at++
  const fresh = await answer(reader, true)
  assert.equal(fresh.evidence[0].references, undefined)
  assert.doesNotMatch(JSON.stringify(await answer(reader)), /Also running|41\/attempts/)
})

function recent(rows, jobs, total = rows.length, timeoutStep, event = 'push') {
  const calls = []
  const history = githubWorkflow(info('history'), async (url, signal) => {
    calls.push(url)
    if (url.includes('/workflows/')) return Response.json({ total_count: total, workflow_runs: rows })
    return Response.json(await jobs(url, signal))
  }, { ...workflowSpec, event, activity: 'completed', activityLimit: 5, timeoutStep }, now)
  return { calls, reader: createReader(options([history])) }
}

const stopped = { ...run, status: 'completed', conclusion: 'cancelled' }
const interrupted = {
  ...job, conclusion: 'cancelled', started_at: '2025-12-31T18:00:00Z', completed_at: '2025-12-31T23:30:23Z',
  steps: [{ name: 'Build', status: 'completed', conclusion: 'cancelled' }]
}

const dispatch = { ...stopped, event: 'workflow_dispatch', conclusion: 'success' }
const dispatchSpec = { ...workflowSpec, event: dispatch.event }
const advisory = { ...job, steps: job.steps.map(s => ({ ...s, status: 'completed' })) }
const built = { ...job, id: 8, conclusion: 'success', steps: [] }

test('required jobs must each pass exactly once on the same complete attempt', async () => {
  const linux = { ...built, name: 'installer (linux)' }
  const mac = { ...built, id: 9, name: 'installer (mac)' }
  for (const row of [dispatch, { ...dispatch, event: 'push' }]) {
    const requiredJobs = [linux.name, mac.name]
    const spec = { ...workflowSpec, event: row.event, requiredJobs }
    const good = actions({ total_count: 3, jobs: [linux, mac, { ...job, conclusion: 'skipped' }] }, row, spec)
    const result = await answer(good.reader)
    assert.equal(result.verdict, 'verified')
    assert.equal(good.calls.length, 2)
    assert.match(result.evidence[0].detail, /Required jobs 2\/2 passed/)
    assert.deepEqual(result.evidence[0].references.map(r => r.label), [
      'Required job · installer (linux) · success', 'Required job · installer (mac) · success'
    ])
    for (const jobs of [[linux], [linux, { ...mac, conclusion: 'skipped' }],
      [linux, mac, { ...mac, id: 10 }], [linux, { ...mac, run_attempt: 1 }],
      [linux, { ...mac, name: 'do not echo' }]]) {
      const [item] = (await answer(actions({ total_count: jobs.length, jobs }, row, spec).reader)).evidence
      assert.equal(item.status, 'partial')
      assert.doesNotMatch(JSON.stringify(item), /host.invalid|do not echo|Required jobs 2\/2 passed/)
    }
    const page = [linux, mac, ...Array.from({ length: 48 }, (_, i) => ({ ...built, id: 10 + i }))]
    const [truncated] = (await answer(actions({ total_count: 51, jobs: page }, row, spec).reader)).evidence
    assert.equal(truncated.status, 'partial')
    assert.match(truncated.detail, /First 50 of 51.*Required jobs incomplete/)
    assert.equal(truncated.references.length, 2)
    const offline = actions(() => { throw Error('offline') }, row, spec)
    assert.equal((await answer(offline.reader)).verdict, 'unknown')
  }
})

test('a pending matrix links its reviewed jobs without hiding other failures or mixing attempts', async () => {
  const jobs = [job, { ...built, name: 'Linux' }, { ...job, name: 'Mac', id: 10, status: 'queued', conclusion: null, steps: [] }]
  const spec = { ...workflowSpec, requiredJobs: ['Linux', 'Mac'] }
  const { reader } = actions({ total_count: jobs.length, jobs }, run, spec)
  const result = await answer(reader)
  const [item] = result.evidence
  assert.equal(item.status, 'pending')
  assert.match(item.detail, /Required jobs 1\/2 passed/)
  assert.deepEqual(item.references.map(r => r.label), [
    'Failed job · Build', 'Required job · Linux · success', 'Required job · Mac · queued'
  ])
  assert.equal(item.references[2].url, 'https://github.com/example/team/actions/runs/42/job/10')
  assert.doesNotMatch(JSON.stringify(result), /host.invalid|do not echo/)
  const failed = actions({ total_count: 1, jobs: [{ ...job, name: 'Linux' }] }, run, spec)
  const [red] = (await answer(failed.reader)).evidence
  assert.equal(red.references.length, 1)
  assert.match(red.references[0].label, /Linux.*failure.*Build failed/)
  const working = { ...advisory, name: 'Linux', status: 'in_progress', conclusion: null }
  const [active] = (await answer(actions({ total_count: 1, jobs: [working] }, run, spec).reader)).evidence
  assert.deepEqual(active.references.map(r => r.label), ['Required job · Linux · in_progress · Build failed'])
  assert.match(red.detail, /Build failed/)
})

test('required job selectors reject ambiguous lists and activity windows', () => {
  for (const requiredJobs of [[], ['a', 'a'], [' '], ['bad\nname'], [null], 'Build',
    Array.from({ length: 51 }, (_, i) => 'job ' + i)]) {
    assert.throws(() => actions(null, run, { ...workflowSpec, requiredJobs }), /Invalid workflow selector/)
  }
  assert.throws(() => actions(null, run, { ...workflowSpec, requiredJobs: ['Build'], activity: 'queued' }),
    /Invalid workflow selector/)
})

test('a successful dispatch exposes an advisory failure without certifying the release', async () => {
  const { reader, calls } = actions({ total_count: 2, jobs: [built, advisory] }, dispatch, dispatchSpec)
  const result = await answer(reader)
  const [row] = result.evidence
  assert.equal(result.verdict, 'unknown')
  assert.equal(row.status, 'partial')
  assert.match(row.detail, /success.*1 passed, 1 failed.*Build failed/)
  assert.ok(calls[1].endsWith('/runs/42/attempts/2/jobs?per_page=50'))
  assert.equal(row.references[0].url, 'https://github.com/example/team/actions/runs/42/job/7')
  assert.doesNotMatch(JSON.stringify(row), /do not echo|host.invalid/)
})

test('dispatch success requires a complete job page with a pass and no interruptions', async () => {
  for (const jobs of [[], [built, interrupted], [{ ...built, run_attempt: 1 }], [{ ...built, conclusion: 'skipped' }],
    Array.from({ length: 50 }, (_, i) => ({ ...built, id: i + 1 }))]) {
    const { reader } = actions({ total_count: jobs.length === 50 ? 51 : jobs.length, jobs }, dispatch, dispatchSpec)
    const [row] = (await answer(reader)).evidence
    assert.equal(row.status, 'partial')
    if (jobs.includes(interrupted)) assert.match(row.references[0].label, /Cancelled job/)
  }
  const missing = actions(() => { throw Error('offline') }, dispatch, dispatchSpec)
  const [row] = (await answer(missing.reader)).evidence
  assert.equal(row.status, 'partial')
  assert.match(row.detail, /success.*Job detail unavailable/)
  const good = actions({ total_count: 2, jobs: [built, { ...job, conclusion: 'skipped', steps: [] }] }, dispatch, dispatchSpec)
  assert.equal((await answer(good.reader)).evidence[0].status, 'pass')
})

test('dispatch history inspects successes independently and links their interrupted jobs', async () => {
  const { reader } = recent([dispatch, { ...dispatch, id: 41 }], url => {
    if (url.includes('/41/')) throw Error('offline')
    return { total_count: 2, jobs: [built, advisory] }
  }, 2, undefined, dispatch.event)
  const [row] = (await answer(reader)).evidence
  assert.equal(row.status, 'partial')
  assert.match(row.references[0].label, /success.*1 passed, 1 failed/)
  assert.match(row.references[1].label, /42 · Failed job · Build/)
  assert.match(row.references[2].label, /41 .*success.*Job detail unavailable/)
})

test('a completed window links older cancellations even when a newer dispatch passed', async () => {
  const newer = { ...stopped, id: 51, conclusion: 'success', head_sha: 'c'.repeat(40) }
  const { reader, calls } = recent([newer, stopped], () => ({ total_count: 2, jobs: [
    { ...job, steps: job.steps.map(s => ({ ...s, status: 'completed' })) }, { ...interrupted, id: 9 }
  ] }))
  const result = await answer(reader)
  assert.equal(result.verdict, 'unknown')
  const [row] = result.evidence
  assert.equal(row.subject, undefined)
  assert.equal(row.status, 'partial')
  assert.match(row.detail, /2 completed runs.*1 success.*1 cancelled/)
  assert.deepEqual(calls, [
    'https://api.github.com/repos/example/team/actions/workflows/ci.yml/runs?branch=main&per_page=5&event=push&status=completed',
    'https://api.github.com/repos/example/team/actions/runs/42/attempts/2/jobs?per_page=50'
  ])
  const root = 'https://github.com/example/team/actions/runs/'
  assert.deepEqual(row.references.map(r => r.url), [
    root+'51/attempts/2', root+'42/attempts/2', root+'42/job/7', root+'42/job/9'
  ])
  assert.match(row.references[0].label, /cccccccccc · success/)
  assert.match(row.references[2].label, /42 · Failed job · Build/)
  assert.equal(row.references[3].label, '42 · Cancelled job · Build · job ran 330 min')
  assert.doesNotMatch(JSON.stringify(row), /do not echo|host.invalid|timeout|timed out/i)
})

const checkUrl = 'https://api.github.com/repos/example/team/check-runs/7'
const cancelledBuild = { ...interrupted, check_run_url: checkUrl }
const limitNotice = {
  path: '.github', start_line: 1, end_line: 1, annotation_level: 'failure', title: '', raw_details: '',
  message: 'The job has exceeded the maximum execution time of 5h30m0s'
}
function interruptedRead(jobs, annotations, step = 'Build') {
  return recent([stopped], (url, signal) => url.includes('/check-runs/') ?
    annotations(signal) : { total_count: jobs.length, jobs }, 1, step)
}

test('history links a timeout notice only to its cancelled job and shares the job deadline', async () => {
  const { reader, calls } = interruptedRead([
    cancelledBuild, { ...cancelledBuild, id: 8, check_run_url: checkUrl.replace('/7', '/8') }
  ], signal => {
    assert.equal(signal.aborted, false)
    return [{ message: 'do not echo' }, limitNotice]
  })
  const result = await answer(reader)
  assert.equal(result.verdict, 'unknown')
  const [row] = result.evidence
  assert.equal(row.status, 'partial')
  assert.equal(row.references[1].label, '42 · Cancelled job · Build · job ran 330 min · timeout notice (330 min limit)')
  assert.equal(row.references[2].label, '42 · Cancelled job · Build · job ran 330 min')
  assert.doesNotMatch(JSON.stringify(result), /do not echo|exceeded the maximum|host.invalid/)
  assert.equal(calls.length, 3)
  assert.equal(calls[2], checkUrl + '/annotations?per_page=100')
  assert.deepEqual((await answer(reader)).evidence[0].references, row.references)
  assert.equal(calls.length, 3)
})

test('whole hours and sub-hour limits use the same minute units', async () => {
  for (const [duration, started_at, minutes] of [
    ['1h0m0s', '2025-12-31T22:30:00Z', 60], ['30m0s', '2025-12-31T23:00:00Z', 30]
  ]) {
    const { reader } = interruptedRead([{ ...cancelledBuild, started_at }], () => [
      { ...limitNotice, message: limitNotice.message.replace('5h30m0s', duration) }
    ])
    assert.ok((await answer(reader)).evidence[0].references[1].label.endsWith('timeout notice ('+minutes+' min limit)'))
  }
})

test('a missing, unrelated or contradictory notice cannot turn elapsed time into a timeout', async () => {
  for (const annotations of [
    () => { throw Error('do not echo') }, () => ({}), () => [], () => [limitNotice, limitNotice],
    () => [limitNotice, ...Array(99).fill({})],
    ...[{ message: limitNotice.message.replace('5h30', '1h0') }, { annotation_level: 'warning' }, { path: 'code.ts' }, { title: 'do not echo' },
      { raw_details: 'do not echo' }, { start_line: 2 }, { message: limitNotice.message + ' do not echo' },
      { message: limitNotice.message.replace('5h30', '6h30') }, { message: limitNotice.message.replace('5h30', '0h90') }
    ].map(change => () => [{ ...limitNotice, ...change }])
  ]) {
    const { reader, calls } = interruptedRead([cancelledBuild], annotations)
    const [row] = (await answer(reader)).evidence
    assert.equal(calls.length, 3)
    assert.equal(row.references[1].label, '42 · Cancelled job · Build · job ran 330 min')
    assert.equal(row.status, 'partial')
    assert.doesNotMatch(JSON.stringify(row), /do not echo|timeout/i)
  }
})

test('history starts sibling checks before waiting for a timeout notice', async () => {
  const first = Promise.withResolvers()
  const siblingUrl = checkUrl.replace('/7', '/8')
  let pending
  const { reader } = recent([stopped, { ...stopped, id: 43 }], (url, signal) => {
    if (url.startsWith(checkUrl)) {
      pending = signal
      return first.promise
    }
    if (url.startsWith(siblingUrl)) {
      assert.equal(pending.aborted, false)
      first.resolve([limitNotice])
      return []
    }
    return { total_count: 1, jobs: [url.includes('/42/') ? cancelledBuild :
      { ...cancelledBuild, id: 8, run_id: 43, check_run_url: siblingUrl }] }
  }, 2, 'Build')
  const [row] = (await answer(reader)).evidence
  assert.match(row.references[1].label, /timeout notice/)
  assert.doesNotMatch(row.references[3].label, /timeout notice/)
})

test('stalled optional evidence cannot erase a completed job or update a cached answer late', async () => {
  const gate = Promise.withResolvers()
  let request
  const { reader } = interruptedRead([cancelledBuild], signal => {
    request = signal
    return gate.promise
  })
  const result = await answer(reader)
  assert.equal(request.aborted, true)
  assert.equal(result.evidence[0].references[1].label, '42 · Cancelled job · Build · job ran 330 min')
  gate.resolve([limitNotice])
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual((await answer(reader)).evidence, result.evidence)
})

test('only the configured step of a validated attempt can trigger annotation reads', async () => {
  for (const changes of [
    { check_run_url: checkUrl + '0' }, { check_run_url: 'https://host.invalid/' },
    { run_attempt: 1 }, { conclusion: 'failure' }, { completed_at: null }, { steps: [] }
  ]) {
    const { reader, calls } = interruptedRead([{ ...cancelledBuild, ...changes }], () => [limitNotice])
    const result = await answer(reader)
    assert.equal(calls.length, 2)
    assert.doesNotMatch(JSON.stringify(result), /timeout|host.invalid/i)
  }
  for (const config of [{ timeoutStep: 'Build' }, { activity: 'completed', timeoutStep: 'unreviewed' }]) {
    assert.throws(() => githubWorkflow(info('bad'), assert.fail, { ...workflowSpec, ...config }), /selector/)
  }
})

test('completed history never qualifies a release, even when empty or entirely successful', async () => {
  for (const rows of [[], [{ ...stopped, conclusion: 'success' }]]) {
    const { reader, calls } = recent(rows, () => assert.fail())
    const result = await answer(reader)
    assert.equal(result.verdict, 'unknown')
    assert.equal(result.evidence[0].status, 'partial')
    assert.equal(calls.length, 1)
  }
})

test('completed windows validate every run before accessing any job page', async () => {
  for (const invalid of [run, { ...stopped, conclusion: null }, { ...stopped, conclusion: 'unknown' },
    { ...stopped, run_attempt: 0 }, { ...stopped, head_branch: 'elsewhere' }]) {
    const { reader, calls } = recent([stopped, { ...invalid, id: 43 }], () => assert.fail())
    assert.equal((await answer(reader)).evidence[0].status, 'unavailable')
    assert.equal(calls.length, 1)
  }
})

test('incomplete history pages keep only verified attempt data and never infer timeout from duration', async () => {
  for (const invalid of [{ ...interrupted, run_attempt: 1 }, { ...interrupted, status: 'queued', conclusion: null }]) {
    const { reader } = recent([stopped], () => ({ total_count: 1, jobs: [invalid] }))
    const [row] = (await answer(reader)).evidence
    assert.equal(row.references.length, 1)
    assert.match(row.references[0].label, /Job detail unavailable/)
  }
  for (const stamp of ['2027-12-31T23:00:00Z', '2025-12-30T18:00:00Z', 'private text', null]) {
    const { reader } = recent([stopped], () => ({ total_count: 1, jobs: [{ ...interrupted, completed_at: stamp }] }))
    assert.equal((await answer(reader)).evidence[0].references[1].label, '42 · Cancelled job · Build')
  }
})

test('large histories reserve a place for each attempt and disclose bounded diagnostics', async () => {
  const rows = Array.from({length: 5}, (_, i) => ({ ...stopped, id: 10+i }))
  const { reader } = recent(rows, url => {
    const run_id = Number(url.split('/runs/')[1].split('/')[0])
    return {total_count: 51, jobs: Array.from({length: 50}, (_, i) => ({ ...interrupted, run_id, id: 100*run_id+i }))}
  }, 11)
  const [row] = (await answer(reader)).evidence
  assert.equal(row.references.length, 50)
  assert.equal(row.references.filter(r => r.url.includes('/attempts/')).length, 5)
  assert.match(row.detail, /5 of 11 completed runs/)
  assert.match(row.references[0].label, /First 50 of 51.*9 of 50 job links/)
})

test('a rejected history job read cannot erase a sibling or copy provider error text', async () => {
  const { reader } = recent([stopped, { ...stopped, id: 65 }], url => {
    if (url.includes('/42/')) throw Error('do not echo')
    return { total_count: 1, jobs: [{ ...interrupted, run_id: 65, completed_at: '2025-12-31T18:00:30Z' }] }
  })
  const result = await answer(reader)
  const { references } = result.evidence[0]
  assert.equal(references.length, 3)
  assert.match(references[0].label, /Job detail unavailable/)
  assert.equal(references[2].label, '65 · Cancelled job · Build · job ran under 1 min')
  assert.doesNotMatch(JSON.stringify(result), /do not echo/)
})

test('one bounded HTML read names all mismatches without returning provider text', async () => {
  let calls = 0
  let stamp = epoch
  const clock = () => stamp
  let body = '<main>old private-fragment</main>'
  const checks = { diagram: text => text.includes('<svg>'), instructions: text => text.includes('📦') }
  const page = htmlPage(info('site'), async (url, signal) => {
    assert.equal(url, info('site').url)
    assert.ok(signal instanceof AbortSignal)
    calls++
    return new Response(body, { headers: { 'Content-Type': 'Text/HTML; charset=utf-8' } })
  }, checks, clock)
  delete checks.diagram
  const reader = createReader({ ...options([page]), now: clock })
  const failed = await answer(reader)
  assert.equal(failed.verdict, 'blocked')
  assert.equal(failed.evidence[0].detail, 'HTML differs · diagram, instructions')
  assert.doesNotMatch(JSON.stringify(failed), /private-fragment/)
  await answer(reader)
  assert.equal(calls, 1)
  stamp++
  body = '<main>📦</main>'
  assert.equal((await answer(reader, true)).evidence[0].detail, 'HTML differs · diagram')
  stamp++
  body = '<main><svg></svg>📦</main>'
  assert.equal((await answer(reader, true)).verdict, 'verified')
  assert.equal(calls, 3)
})

test('unreadable HTML stays unknown, wrong representations fail and neither runs checks', async () => {
  const html = { 'content-type': 'text/html' }
  let ran = false
  const redirected = new Response('do not return', { headers: html })
  Object.defineProperty(redirected, 'redirected', { value: true })
  for (const [verdict, responses] of [
    ['unknown', [
      ...[401, 403, 408, 429, 503].map(status => new Response('do not return', { status })),
      new Response('x'.repeat(512 * 1024 + 1), { headers: html }),
      new Response(Uint8Array.of(0xff), { headers: html })
    ]],
    ['blocked', [
      redirected, new Response('do not return'), new Response('', { headers: html }),
      new Response('do not return', { headers: { ...html, 'content-range': 'bytes 0-12/100' } }),
      ...[206, 302, 404].map(status => new Response('do not return', { status, headers: html }))
    ]]
  ]) {
    for (const res of responses) {
      const page = htmlPage(info('site'), async () => res, { logo: () => { ran = true; return true } }, now)
      const data = await answer(createReader(options([page])))
      assert.equal(data.verdict, verdict)
      assert.doesNotMatch(JSON.stringify(data), /do not return/)
      assert.ok(res.bodyUsed)
    }
  }
  assert.equal(ran, false)
})

test('HTML comparisons require named host predicates and strict boolean results', async () => {
  const get = async () => new Response('<main>private-fragment</main>', { headers: { 'content-type': 'text/html' } })
  for (const checks of [{}, { '': () => true }, { 'bad\nlabel': () => true }, { logo: true },
    { 'line\u2028break': () => true }, { 'two, labels': () => true }, { 'a · b': () => true },
    Object.fromEntries(Array.from({ length: 9 }, (_, i) => [i, () => true]))]) {
    assert.throws(() => htmlPage(info('site'), get, checks, now), TypeError)
  }
  for (const check of [() => 'private-fragment', () => { throw Error('private-fragment') }, async () => { throw Error('private-fragment') }]) {
    const data = await answer(createReader(options([htmlPage(info('site'), get, { logo: check }, now)])))
    assert.equal(data.verdict, 'unknown')
    assert.doesNotMatch(JSON.stringify(data), /private-fragment/)
  }
})

test('page and endpoint reads keep the destination advertised at construction', async () => {
  for (const kind of ['page', 'endpoint']) {
    const config = info(kind)
    let requested
    const get = async url => {
      requested = url
      return new Response('<main></main>', { headers: { 'content-type': 'text/html' } })
    }
    const check = kind === 'page' ? htmlPage(config, get, { main: async html => html.includes('<main>') }, now)
      : endpoint(config, get, 200, undefined, now)
    config.url = 'https://example.org/changed'
    const result = await answer(createReader(options([check])))
    assert.equal(requested, info(kind).url)
    assert.equal(result.evidence[0].url, requested)
    assert.equal(result.verdict, 'verified')
  }
})

test('link the longest running reviewed jobs independently of a failure on another shard', async () => {
  const active = (id, name, started_at) => ({
    ...job, id, name, started_at, status: 'in_progress', conclusion: null,
    steps: [{ name: 'Build', status: 'in_progress', started_at: '2025-12-31T23:59:00Z' }]
  })
  const jobs = [
    active(8, 'Linux', '2025-12-31T23:56:59Z'),
    active(9, 'macOS', '2025-12-31T22:45:00Z'),
    active(10, 'private label', '2025-11-01T00:00:00Z'),
    active(11, 'Windows', '2025-12-31T23:59:50Z'),
    active(12, 'Tools', '2025-12-31T23:59:59Z'),
    job
  ]
  const { reader, calls } = actions({ total_count: jobs.length, jobs }, run, {
    ...workflowSpec, jobs: ['Linux', 'macOS', 'Windows', 'Tools']
  })
  const result = await answer(reader)
  assert.equal(calls.length, 2)
  assert.equal(result.verdict, 'unknown')
  assert.doesNotMatch(JSON.stringify(result), /private label|do not echo/)
  assert.match(result.evidence[0].detail, /Build failed · https:.*\/job\/7/)
  assert.deepEqual(result.evidence[0].references, [
    ['Failed job · Build', 7], ['Running job · macOS · 75 min', 9],
    ['Running job · Linux · 3 min', 8], ['Running job · Windows · 0 min', 11]
  ].map(([label, id]) => ({ label, url: 'https://github.com/example/team/actions/runs/42/job/' + id })))
})

test('a reviewed active step keeps its own clock and link after a different job failed', async () => {
  const start = '2025-12-31T23:20:00Z'
  const step = { name: 'Install packages', status: 'in_progress', started_at: '2025-12-31T23:24:55Z' }
  const spec = { ...workflowSpec, jobs: ['Linux'], steps: ['Build', step.name], runningSteps: true }
  async function read(steps, options = spec) {
    const active = { ...job, id: 8, name: options.jobs[0], started_at: start, status: 'in_progress', conclusion: null, steps }
    const { reader, calls } = actions({ total_count: 2, jobs: [job, active] }, run, options)
    const result = await answer(reader)
    assert.equal(calls.length, 2)
    assert.equal(result.verdict, 'unknown')
    const [failed, running] = result.evidence[0].references
    assert.equal(failed.label, 'Failed job · Build')
    assert.ok(failed.url.endsWith('/job/7'))
    assert.ok(running.url.endsWith('/job/8'))
    assert.doesNotMatch(JSON.stringify(result), /private label/)
    return running.label
  }
  const base = 'Running job · Linux · 40 min'
  assert.equal(await read([step]), base + ' · Install packages · 35 min')
  assert.equal(await read([{ ...step, started_at: start }]), base + ' · Install packages · 40 min')
  assert.equal(await read([step], { ...spec, runningSteps: false }), base)
  for (const steps of [
    [], [step, step], [step, { ...step, name: 'private label' }], [{ ...step, name: 'private label' }],
    [{ ...step, started_at: '2025-12-31T23:19:59Z' }], [{ ...step, started_at: '2026-01-01T00:00:01Z' }],
    [{ ...step, started_at: 'private label' }], [{ ...step, started_at: null }],
    [{ ...step, conclusion: 'success' }], [{ ...step, completed_at: start }], [{ ...step, status: 'queued' }]
  ]) assert.equal(await read(steps), base)
  const long = 'a'.repeat(64)
  assert.equal(await read([{ ...step, name: long }], { ...spec, jobs: [long], steps: ['Build', long] }),
    'Running job · ' + long + ' · 40 min')
  assert.throws(() => actions({}, run, { ...spec, runningSteps: 'yes' }), /Invalid workflow selector/)
})

test('running job times must be canonical and cannot replace a failed step or a required job', async () => {
  const active = { ...job, name: 'Linux', status: 'in_progress', conclusion: null, steps: [] }
  const spec = { ...workflowSpec, jobs: ['Linux'] }
  for (const started_at of [undefined, 'caller text', '2025-02-30T11:00:00Z', '2026-01-01T00:00:01Z']) {
    const result = await answer(actions({ total_count: 1, jobs: [{ ...active, started_at }] }, run, spec).reader)
    assert.equal(result.evidence[0].references, undefined)
  }
  const timed = { ...active, started_at: '2025-12-31T23:50:00Z' }
  for (const [item, config, prefix] of [
    [{ ...timed, steps: [{ name: 'Build', status: 'completed', conclusion: 'failure' }] }, spec, 'Failed step in open job'],
    [timed, { ...spec, requiredJobs: ['Linux'] }, 'Required job']
  ]) {
    const result = await answer(actions({ total_count: 1, jobs: [item] }, run, config).reader)
    assert.equal(result.evidence[0].references.length, 1)
    assert.ok(result.evidence[0].references[0].label.startsWith(prefix))
  }
})

test('a cancelled job without a runner stays separate from test failures and execution time', async () => {
  const row = { ...stopped, conclusion: 'failure' }
  const idle = { ...interrupted, name: 'macos', steps: [], runner_id: 0, runner_name: '' }
  const read = async (jobs, spec = { ...workflowSpec, jobs: ['macos'] }) => {
    const { reader, calls } = actions({ total_count: jobs.length, jobs }, row, spec)
    const result = await answer(reader)
    assert.equal(calls.length, 2)
    assert.equal(result.verdict, 'blocked')
    return result.evidence[0]
  }
  const evidence = await read([idle])
  assert.deepEqual(evidence.references, [{
    label: 'Cancelled job · macos · no runner recorded',
    url: 'https://github.com/example/team/actions/runs/42/job/7'
  }])
  assert.match(evidence.detail, /0 failed, 0 open, 1 other/)
  const both = await read([idle, { ...job, id: 8 }])
  assert.match(both.detail, /1 failed.*job\/8/)
  assert.match(both.references[0].label, /Failed job/)
  assert.equal(both.references[1].label, evidence.references[0].label)
  const required = await read([idle], { ...workflowSpec, requiredJobs: ['macos'] })
  assert.equal(required.references.length, 1)
  assert.equal(required.references[0].label, 'Required job · macos · cancelled · no runner recorded')
  for (const patch of [{ runner_id: 1 }, { runner_id: null }, { runner_name: 'private' }, { steps: null },
    { steps: interrupted.steps }, { conclusion: 'skipped' }]) {
    assert.doesNotMatch(JSON.stringify(await read([{ ...idle, ...patch }])), /no runner recorded|private/)
  }
  const history = recent([stopped], () => ({ total_count: 1, jobs: [{ ...idle, name: 'private' }] }))
  const entry = (await answer(history.reader)).evidence[0].references[1]
  assert.equal(entry.label, '42 · Cancelled job · no runner recorded')
  const unknown = recent([stopped], () => ({ total_count: 1, jobs: [{ ...idle, runner_id: null }] }))
  assert.equal((await answer(unknown.reader)).evidence[0].references[1].label, '42 · Cancelled job')
})

const shard = (index, overrides = {}) => ({
  index,
  report: {
    version: 1, shard: { index, count: 2 }, ok: true,
    results: [{ label: '//:compile', status: 'ran', durationMs: 73_000 }, { label: 'private', status: 'hit' }],
    counts: { ran: 1, hit: 1, failed: 0, skipped: 0 },
    parts: { ms: { plan: 2300 } },
    notStored: [{ reason: 'it passed, but failed when confined to its declared inputs', count: 1 }],
    ...overrides
  }
})

test('key comparison follows moved rows without exposing keys or implying hits', () => {
  const keyed = (index, name, key) => shard(index, {
    results: [{ label: name, status: 'ran', durationMs: 42, key }, { label: 'private', status: 'hit', key: 'e'.repeat(64) }]
  })
  const baseline = [keyed(0, 'private build', 'a'.repeat(64)), keyed(1, 'private build', 'b'.repeat(64))]
  const moved = keyed(0, 'private build', 'b'.repeat(64))
  const changed = keyed(1, 'private build', 'c'.repeat(64))
  assert.deepEqual(compareWorkspaceKeys(2, [changed, moved], baseline),
    { rows: 4, complete: true, matched: 3, changed: 1, added: 0 })
  assert.deepEqual(compareWorkspaceKeys(2, [keyed(1, 'new', 'b'.repeat(64))], baseline),
    { rows: 2, complete: false, matched: 1, changed: 0, added: 1 })
  assert.equal(compareWorkspaceKeys(2, baseline, baseline).matched, 4)
  for (const invalid of [[], [moved, moved], [shard(0), moved], [keyed(1, 'private', 'c'.repeat(64)), moved],
    [keyed(1, 'test', 'x'.repeat(64)), moved], [keyed(1, 'test', undefined), moved]]) {
    assert.equal(compareWorkspaceKeys(2, invalid, baseline), undefined)
    assert.equal(compareWorkspaceKeys(2, baseline, invalid), undefined)
  }
  assert.equal(compareWorkspaceKeys(2, [moved], [changed]), undefined)
})

test('workspace evidence counts rows, preserves partial coverage and never forwards runner text', () => {
  const one = workspaceResults(2, [shard(1)])
  assert.equal(one.complete, false)
  assert.match(one.detail, /Partial 1\/2 shards .*Cache hits 1 of 2 rows/)
  const two = workspaceResults(2, [
    shard(1, { notStored: [{ reason: 'private diagnostic', count: 1 }] }), shard(0)
  ], new Map([['//:compile', 'Build']]))
  assert.equal(two.complete, true)
  assert.equal(two.rows, 4)
  assert.equal(two.hit, 2)
  assert.match(two.detail, /1 confinement, 1 other/)
  assert.match(two.detail, /Longest Build 1m 13s \(shard 0\) · Max planning 2s/)
  assert.doesNotMatch(JSON.stringify(two), /private|compile/)
  assert.equal(workspaceResults(2, [shard(0)], new Map([['//:compile', 'bad\nlabel']])).slowest.name, 'target')
})

test('a strict target budget counts successful and failed executions on the measured shards only', () => {
  const reports = [1, 0].map(index => shard(index, {
    ok: false, counts: { ran: 3, failed: 1, hit: 1, skipped: 1 }, notStored: [],
    results: [
      { label: 'secret', status: 'ran', durationMs: 300000 },
      { label: 'below', status: 'ran', durationMs: 299999.99 },
      { label: 'pass', status: 'ran', durationMs: 500000 },
      { label: 'broken', status: 'failed', durationMs: 600000 },
      { label: 'restored', status: 'hit', durationMs: 800000 },
      { label: 'left out', status: 'skipped', durationMs: 800000 }
    ]
  }))
  const names = new Map([['pass', 'Replay']])
  const measured = rows => workspaceResults(2, rows, names, { budgetMs: 300000 })
  const budget = measured(reports).budget
  assert.deepEqual(budget, {
    budgetMs: 300000, shards: 2, ran: 4, failed: 2,
    isolation: { timed: 0, prior: 0, untimed: 0 }, longestPassing: { name: 'Replay', ms: 500000, shard: 0 }
  })
  assert.deepEqual(measured(reports.toReversed()).budget, budget)
  const partial = measured([reports[0]])
  assert.equal(partial.complete, false)
  assert.deepEqual(partial.budget, {
    budgetMs: 300000, shards: 1, ran: 2, failed: 1,
    isolation: { timed: 0, prior: 0, untimed: 0 }, longestPassing: { name: 'Replay', ms: 500000, shard: 1 }
  })
  assert.equal(measured([shard(0), reports[0]]).budget.shards, 1)
  assert.deepEqual(measured([shard(0)]).budget, {
    budgetMs: 300000, shards: 0, ran: 0, failed: 0, isolation: { timed: 0, prior: 0, untimed: 0 }, longestPassing: undefined
  })
  const tied = structuredClone(reports)
  tied[1].report.results[0].durationMs = 500000
  assert.equal(workspaceResults(2, tied, new Map([...names, ['secret', 'Build']]), {
    budgetMs: 300000
  }).budget.longestPassing.name, 'Build')
  const failsOnly = workspaceResults(2, reports, names, { budgetMs: 600000 })
  assert.equal(failsOnly.budget.failed, 2)
  assert.equal(failsOnly.budget.longestPassing, undefined)
  assert.equal(workspaceResults(2, reports).budget, undefined)
  assert.equal(workspaceResults(2, reports, undefined, { budgetMs: 300000 }).budget.longestPassing.name, 'target')
  assert.doesNotMatch(JSON.stringify(measured(reports)), /secret|broken|restored|left out/)
  for (const budgetMs of [NaN, Infinity, -1, 0, 0.1, '300000', null, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(workspaceResults(2, reports, names, { budgetMs }), undefined)
  }
})

test('the isolation breakdown uses only slow passes with individual cache reasons', () => {
  const reason = 'it passed, but failed when confined to its declared inputs'
  const prior = reason + ', on an earlier run'
  const pass = (label, notStored, durationMs = 300000) => ({ label, status: 'ran', durationMs, notStored })
  const report = shard(0, {
    ok: false, counts: { ran: 6, failed: 1, hit: 1, skipped: 0 },
    notStored: [{ reason, count: 4 }, { reason: prior, count: 1 }],
    results: [
      { ...pass('timed', reason), parts: { ms: { failedConfinement: 0 } } },
      pass('remembered', prior), pass('older-format', reason),
      pass('below-limit', reason, 299999.99), pass('no-reason', undefined),
      pass('private', 'unrecognized runner text'),
      { ...pass('failed', prior), status: 'failed' }, { ...pass('hit', prior), status: 'hit' }
    ]
  })
  const read = () => workspaceResults(2, [report], undefined, { budgetMs: 300000 })
  const partial = read()
  assert.equal(partial.complete, false)
  assert.equal(partial.budget.ran, 5)
  assert.deepEqual(partial.budget.isolation, { timed: 1, prior: 1, untimed: 1 })
  assert.doesNotMatch(JSON.stringify(partial), /unrecognized runner text|private/)
  report.report.notStored.pop()
  assert.equal(read(), undefined)
})

test('rank only explicit confinement retries with approved names, independent of keys and shard order', () => {
  const reason = 'it passed, but failed when confined to its declared inputs'
  const run = (label, durationMs) => ({ label, durationMs, status: 'ran', notStored: reason })
  const part = (index, results) => shard(index, {
    results, counts: { ran: results.length, hit: 0, failed: 0, skipped: 0 },
    notStored: [{ reason, count: results.length }]
  })
  const names = new Map([['a', 'Build'], ['b', 'Tests'], ['c', 'Docs']])
  const a = part(0, [run('b', 20), run('a', 20), run('hidden', 55)])
  const b = part(1, [run('a', 10), run('c', 20), run('b', 0)])
  const expected = [
    { name: 'target', ms: 55, shard: 0 },
    { name: 'Build', ms: 20, shard: 0 },
    { name: 'Tests', ms: 20, shard: 0 },
    { name: 'Docs', ms: 20, shard: 1 }
  ]
  for (const shards of [[a, b], [b, a]]) {
    assert.deepEqual(workspaceResults(2, shards, names).confinement, expected)
  }
  assert.deepEqual(workspaceResults(2, [shard(0)]).confinement, [])
  const other = shard(0, {
    results: [{ ...run('hidden', 90), notStored: reason + ' private' }, { label: 'cached', status: 'hit' }]
  })
  assert.deepEqual(workspaceResults(2, [other]).confinement, [])
  assert.equal(workspaceResults(2, [part(0, [run('a', 9)]), shard(1, { notStored: [] })]).confinement.length, 1)
  assert.equal(workspaceResults(2, [{ index: 0, report: { ...a.report, notStored: [{ reason, count: 1 }] } }]), undefined)
})

test('workspace evidence rejects ambiguous, missing or inconsistent measurements', () => {
  for (const reports of [[], [shard(0), shard(0)], [shard(2)], [shard(1, { shard: { index: 0, count: 2 } })]]) {
    assert.equal(workspaceResults(2, reports), undefined)
  }
  for (const invalid of [
    { version: 2 }, { shard: { index: 0, count: 1 } }, { results: [] }, { ok: false },
    { counts: { ran: 1, hit: 0, failed: 0, skipped: 0 } }, { parts: { ms: { plan: Infinity } } },
    { notStored: [{ reason: 'untrusted', count: 2 }] },
    { results: [{ status: 'ran', durationMs: -1, label: 'bad' }, { status: 'hit', label: 'ok' }] },
    { results: [{ status: 'unknown', label: 'bad' }] }
  ]) assert.equal(workspaceResults(2, [shard(0, invalid)]), undefined)
})

test('failed targets use bounded, deterministic evidence even on partial runs without keys', () => {
  const part = (index, labels) => shard(index, {
    ok: false, counts: { hit: 0, ran: 0, failed: labels.length, skipped: 0 }, notStored: [],
    results: labels.map(label => ({ status: 'failed', label, durationMs: label === 'private' ? 200 : 100, error: 'secret' }))
  })
  const names = new Map([['a', 'Build'], ['b', 'Docs'], ['private', 'secret\nname']])
  const a = part(0, ['b', 'a'])
  const b = part(1, ['a', 'private', 'b'])
  const examples = [
    { name: 'target', shard: 1, ms: 200 }, { name: 'Build', shard: 0, ms: 100 },
    { name: 'Docs', shard: 0, ms: 100 }, { name: 'Build', shard: 1, ms: 100 }
  ]
  for (const shards of [[a, b], [b, a]]) {
    const result = workspaceResults(2, shards, names)
    assert.equal(result.failed, 5)
    assert.deepEqual(result.failures, examples)
    assert.deepEqual(result.confinement, [])
    assert.doesNotMatch(JSON.stringify(result), /private|secret/)
  }
  assert.deepEqual(workspaceResults(2, [a], names).failures, examples.slice(1, 3))
  assert.deepEqual(workspaceResults(2, [shard(1)]).failures, [])
})

test('workspace failures and skips stay visible even when every shard supplied a report', () => {
  const result = workspaceResults(2, [shard(0), shard(1, {
    ok: false, results: [{ status: 'failed', label: 'secret', durationMs: 75 }, { status: 'skipped', label: 'hidden' }],
    counts: { ran: 0, hit: 0, failed: 1, skipped: 1 }, parts: undefined, notStored: []
  })])
  assert.equal(result.complete, true)
  assert.equal(result.failed, 1)
  assert.equal(result.skipped, 1)
  assert.doesNotMatch(result.detail, /Max planning|hidden|secret/)
})

test('repeated work needs successful runs of the same label and key on different shards', () => {
  const key = 'a'.repeat(64)
  const run = (label, durationMs, id = key) => ({ label, durationMs, key: id, status: 'ran' })
  const part = (index, results) => shard(index, {
    results, notStored: [], counts: { ran: results.length, hit: 0, failed: 0, skipped: 0 }
  })
  const a = part(0, [run('hidden', 3500), run('different', 50000), run('build', 1000)])
  const b = part(1, [run('hidden', 2500), run('different', 60000, 'b'.repeat(64)), run('build', 1000)])
  const names = new Map([['hidden', 'Setup']])
  const result = workspaceResults(2, [a, b], names)
  assert.deepEqual(result.repeated, {
    groups: 2, extraRuns: 2, totalMs: 8000, largest: { name: 'Setup', runs: 2, ms: 6000 }
  })
  assert.deepEqual(workspaceResults(2, [b, a], names).repeated, result.repeated)
  assert.match(result.detail, /Same label and key .*2 extra runs .*Setup .*2 runs .*6s combined/)
  assert.doesNotMatch(JSON.stringify(result), /hidden|different|aaaaa/)
  assert.equal(workspaceResults(2, [a]).repeated, undefined)
  assert.equal(workspaceResults(2, [a, shard(1)]).repeated, undefined)
  assert.equal(workspaceResults(2, [a, part(1, [run('hidden', 1, 'malformed')])]).repeated, undefined)
  assert.equal(workspaceResults(2, [a, part(1, [run('other', 1)])]).repeated.extraRuns, 0)
  assert.equal(workspaceResults(2, [part(0, [run('same', 1), run('same', 2)])]), undefined)
})

test('a cache hit and a failed attempt never count as successful repeated work', () => {
  const row = { label: 'hidden', key: 'd'.repeat(64), durationMs: 1000 }
  const reports = ['ran', 'hit', 'failed', 'ran'].map((status, index) => ({
    index, report: {
      version: 1, shard: { index, count: 5 }, ok: status !== 'failed',
      results: [{ ...row, status }], counts: { ran: 0, failed: 0, hit: 0, skipped: 0, [status]: 1 }
    }
  }))
  const result = workspaceResults(5, reports, new Map([['hidden', 'unsafe\\nlabel']]))
  assert.equal(result.complete, false)
  assert.equal(result.repeated.extraRuns, 1)
  assert.deepEqual(result.repeated.largest, { name: 'target', runs: 2, ms: 2000 })
  assert.doesNotMatch(JSON.stringify(result), /hidden|unsafe|ddddd/)
})

test('time shares count whole groups and legacy confinement rows, excluding hits and skips', () => {
  const reason = 'it passed, but failed when confined to its declared inputs'
  const run = (label, durationMs) => ({ status: 'ran', label, durationMs, notStored: reason, key: 'b'.repeat(64) })
  const a = shard(0, {
    counts: { ran: 5, failed: 0, skipped: 0, hit: 0 },
    results: ['a', 'b', 'c', 'd', 'e'].map(name => run(name, 100)), notStored: [{ reason, count: 5 }]
  })
  const b = shard(1, {
    ok: false, counts: { ran: 1, failed: 1, skipped: 1, hit: 1 },
    results: [run('a', 100), { status: 'failed', label: 'f', durationMs: 400 },
      { status: 'hit', label: 'g', durationMs: 999 }, { status: 'skipped', label: 'h' }]
  })
  assert.equal(workspaceResults(2, [a, b]).timeDetail, 'Summed target time · repeated groups 20.0%, confinement rows 60.0%')
  assert.equal(workspaceResults(2, [a]).timeDetail, 'Summed target time · confinement rows 100.0%')
  assert.equal(workspaceResults(2, [a, shard(1)]).timeDetail, undefined)
  assert.equal(workspaceResults(2, [shard(0)]).timeDetail, undefined)
  a.report.results.forEach(row => { row.durationMs = 0 })
  assert.equal(workspaceResults(2, [a]).timeDetail, undefined)
  a.report.results[0].durationMs = 0.001
  assert.match(workspaceResults(2, [a, b]).timeDetail, /repeated groups 20.0%, confinement rows 20.0%/)
  b.report.results[0].durationMs = 0
  assert.match(workspaceResults(2, [a, b]).timeDetail, /repeated groups <0.1%, confinement rows <0.1%/)
})

test('only measured failed bodies contribute discarded time, never the fallback or a remembered failure', () => {
  const reason = 'it passed, but failed when confined to its declared inputs'
  const prior = reason + ', on an earlier run'
  const row = (label, durationMs, elapsed) => ({
    label, status: 'ran', durationMs, notStored: reason, parts: { ms: { failedConfinement: elapsed } }
  })
  const results = [row('big', 7000, 400), row('private', 2000, 1800),
    { label: 'remembered', durationMs: 1000, status: 'ran', notStored: prior }]
  const part = shard(0, { results, counts: { ran: 3, failed: 0, skipped: 0, hit: 0 },
    notStored: [{ reason, count: 2 }, { reason: prior, count: 1 }] })
  const read = () => workspaceResults(2, [part], new Map([['big', 'Build']]))
  const result = read()
  assert.equal(result.timeDetail, 'Summed target time · confinement rows 90.0%, discarded attempts 22.0% (2s)')
  assert.deepEqual(result.failedAttempts, [{ name: 'target', shard: 0, ms: 1800 }, { name: 'Build', shard: 0, ms: 400 }])
  assert.deepEqual(result.causes, [['confinement', 2], ['prior confinement', 1]])
  assert.doesNotMatch(JSON.stringify(result), /private|remembered/)
  for (const invalid of [-1, 'private', 7001, null, NaN, Infinity]) {
    results[0].parts.ms.failedConfinement = invalid
    assert.equal(read(), undefined)
  }
  results[0].parts.ms.failedConfinement = 7000.04
  assert.equal(read().failedAttempts[0].ms, 7000)
  delete results[0].parts
  assert.doesNotMatch(read().timeDetail, /discarded attempts/)
  assert.equal(read().failedAttempts.length, 1)
  results[2].parts = { ms: { failedConfinement: 20 } }
  assert.equal(read(), undefined)
})

test('a final failure resolves only through the matching package and approved group', () => {
  const key = 'a'.repeat(64)
  const file = 'test/wrong.test.ts'
  const row = { label: '//pkg:test', status: 'failed', durationMs: 3500, failedTestKey: key }
  const part = shard(0, { ok: false, results: [row], notStored: [],
    counts: { failed: 1, ran: 0, hit: 0, skipped: 0 } })
  const tests = new Map([[key, file]])
  const testFiles = new Map([['pkg', tests]])
  const read = (testGroups) => workspaceResults(2, [part], new Map(), { testFiles, testGroups })
  const sample = [{ file: 'pkg/' + file, ms: 3500, shard: 0 }]
  assert.deepEqual(read().failedTests, sample)
  assert.deepEqual(read().discardedTests, [])
  assert.deepEqual(workspaceResults(2, [part]).failedTests, [])
  row.label = '//pkg:test#test/first.test.ts'
  assert.deepEqual(read().failedTests, [])
  const groups = new Set(['//pkg:test'])
  assert.deepEqual(read(groups).failedTests, sample)
  assert.doesNotMatch(JSON.stringify(read(groups)), /first.test|a{64}/)
  for (const label of ['//other:test', '//pkg:test#../test/first.test.ts', '//pkg:test#bad']) {
    row.label = label
    assert.deepEqual(read(groups).failedTests, [])
  }
  row.label = '//pkg:test'
  tests.set(key, 'test/../private.test.ts')
  assert.deepEqual(read().failedTests, [])
  tests.set(key, file)
  row.failedTestKey = 'test/private.test.ts'
  assert.deepEqual(read().failedTests, [])
  row.failedTestKey = key
  row.status = 'ran'
  part.report.ok = true
  part.report.counts = { failed: 0, ran: 1, hit: 0, skipped: 0 }
  assert.deepEqual(read().failedTests, [])
})

test('a short discarded attempt still identifies the longest over-budget retry', () => {
  const reason = 'it passed, but failed when confined to its declared inputs'
  const key = 'd'.repeat(64)
  const rows = [1, 2, 3, 4, 5].map(n => ({
    label: '//pkg:test' + n, durationMs: 700000 / n, status: 'ran', notStored: reason, discardedTestKey: key,
    parts: { ms: { failedConfinement: n * 1000 } }
  }))
  const part = shard(0, { results: rows, counts: { ran: 5, failed: 0, skipped: 0, hit: 0 },
    notStored: [{ reason, count: 5 }] })
  const testFiles = new Map([['pkg', new Map([[key, 'test/Storage.test.ts']])]])
  const read = (budgetMs = 300000) => workspaceResults(2, [part], new Map(), { testFiles, budgetMs })
  rows[0].discardedCase = { backend: 'sqlite', index: 4, total: 8, title: 'private' }
  assert.deepEqual(read().discardedTests.map(r => r.ms), [5000, 4000, 3000, 2000])
  assert.deepEqual(read().slowRetry, { name: 'target', shard: 0, file: 'pkg/test/Storage.test.ts',
    ms: 1000, targetMs: 700000, matrix: 'sqlite case 4 of 8' })
  const item = rows[0].discardedCase
  item.reason = 'assertion'
  item.ms = 0
  assert.equal(read().slowRetry.matrix, 'sqlite case 4 of 8 (assertion, 0ms)')
  for (const ms of [-1, 1001, 0.1, true, 'private', null]) {
    item.ms = ms
    assert.equal(read().slowRetry.matrix, 'sqlite case 4 of 8 (assertion)')
  }
  item.reason = 'private'
  item.ms = 50
  assert.equal(read().slowRetry.matrix, 'sqlite case 4 of 8')
  assert.equal(read(700001).slowRetry, undefined)
  for (const data of [{ backend: 'private' }, { index: 0 }, { total: 3 }, { total: 1000000 }, { index: 2.5 }]) {
    rows[0].discardedCase = { backend: 'postgres', index: 4, total: 8, ...data }
    assert.equal(read().slowRetry.matrix, undefined)
  }
  delete rows[0].parts
  assert.equal(read(400000).slowRetry, undefined)
})

test('discarded test names come only from the recorded package and measured retry', () => {
  const reason = 'it passed, but failed when confined to its declared inputs'
  const key = 'b'.repeat(64)
  const row = { label: '//pkg:test', durationMs: 100, status: 'ran', notStored: reason,
    discardedTestKey: key, parts: { ms: { failedConfinement: 40 } } }
  const part = shard(0, { results: [row], counts: { ran: 1, failed: 0, skipped: 0, hit: 0 },
    notStored: [{ reason, count: 1 }] })
  const files = new Map([[key, 'test/cli/Saved.test.ts']])
  const testFiles = new Map([['pkg', files]])
  const read = () => workspaceResults(2, [part], new Map([['//pkg:test', 'CLI']]), { testFiles })
  assert.deepEqual(read().discardedTests, [{ name: 'CLI', ms: 40, shard: 0, file: 'pkg/test/cli/Saved.test.ts' }])
  assert.deepEqual(workspaceResults(2, [part]).discardedTests, [])
  row.label = '//different:test'
  assert.deepEqual(read().discardedTests, [])
  row.label = '//pkg:test'
  files.set(key, 'test/../outside.test.ts')
  assert.deepEqual(read().discardedTests, [])
  files.set(key, 'test/cli/Saved.test.ts')
  row.discardedTestKey = 'test/raw.test.ts'
  assert.doesNotMatch(JSON.stringify(read()), /raw|Saved/)
  row.discardedTestKey = key
  delete row.parts
  assert.deepEqual(read().discardedTests, [])
})

test('grouped retries identify the failing file only from a verified package index', () => {
  const reason = 'it passed, but failed when confined to its declared inputs'
  const key = 'a'.repeat(64)
  const parent = '//pkg:test'
  const row = { label: parent + '#test/First.test.ts', durationMs: 100, status: 'ran', notStored: reason,
    discardedTestKey: key, parts: { ms: { failedConfinement: 40 } } }
  const part = shard(0, { results: [row], counts: { ran: 1, failed: 0, skipped: 0, hit: 0 },
    notStored: [{ reason, count: 1 }] })
  const files = new Map([[key, 'test/nested/Failed.test.ts']])
  const testFiles = new Map([['pkg', files]])
  const labels = new Map([[parent, 'Unit']])
  const read = () => workspaceResults(2, [part], labels, { testFiles, testGroups: new Set([parent]) })
  assert.deepEqual(read().discardedGroups, [{ file: 'pkg/test/nested/Failed.test.ts', ms: 40, shard: 0 }])
  assert.deepEqual(read().discardedTests, [])
  assert.doesNotMatch(JSON.stringify(read()), /First|aaaaaa/)
  assert.deepEqual(workspaceResults(2, [part], labels, { testFiles }).discardedGroups, [])
  const original = row.label
  for (const label of ['//pkg:other#test/First.test.ts', '//other:test#test/First.test.ts',
    parent + '#../First.test.ts', original + '#other', parent + '#', parent + '#/test/First.test.ts']) {
    row.label = label
    assert.deepEqual(read().discardedGroups, [])
  }
  row.label = original
  for (const path of ['test/../outside.test.ts', '/test/Failed.test.ts', 'test/Bad\n.test.ts', 'notes.txt']) {
    files.set(key, path)
    assert.deepEqual(read().discardedGroups, [])
  }
  files.set(key, 'test/nested/Failed.test.ts')
  row.discardedTestKey = 'b'.repeat(64)
  assert.deepEqual(read().discardedGroups, [])
  row.discardedTestKey = key
  delete row.parts
  assert.deepEqual(read().discardedGroups, [])
})

test('slowest test file uses measured time and a revision-bound name, never a batch suffix', () => {
  const parent = '//pkg:test'
  const key = 'c'.repeat(64)
  const sample = { label: parent + '#test/Batch.test.ts', status: 'ran', durationMs: 8400, slowestTest: { key, ms: 2200 } }
  const config = { testGroups: new Set([parent]), testFiles: new Map([['pkg', new Map([[key, 'test/Actual.test.ts']])]]) }
  const read = (row, options = config) => workspaceResults(2, [shard(0, {
    notStored: row.notStored ? [{ reason: row.notStored, count: 1 }] : [],
    results: [row, { ...sample, label: '//pkg:hit', status: 'hit' }]
  })], new Map(), options)
  assert.deepEqual(read(sample).slowTests, [{ file: 'pkg/test/Actual.test.ts', ms: 2200, shard: 0 }])
  assert.equal(read(sample).slowest.ms, 8400)
  assert.deepEqual(read(sample, {}).slowTests, [])
  assert.deepEqual(read(sample, { testFiles: config.testFiles }).slowTests, [])
  for (const slowestTest of [undefined, null, { key, ms: 999 }, { key, ms: 1000.5 }, { key, ms: 8402 },
    { key: 'a'.repeat(64), ms: 3000 }, { key: 'test/raw.test.ts', ms: 3000 }]) {
    assert.deepEqual(read({ ...sample, slowestTest }).slowTests, [])
  }
  const retry = { ...sample, notStored: 'it passed, but failed when confined to its declared inputs',
    parts: { ms: { failedConfinement: 7200 } } }
  assert.deepEqual(read(retry).slowTests, [])
})

test('grouped retries and final failures on separate shards retain separate file evidence', () => {
  const reason = 'it passed, but failed when confined to its declared inputs'
  const parent = '//pkg:test'
  const label = parent + '#test/Batch.test.ts'
  const discarded = 'a'.repeat(64)
  const failed = 'b'.repeat(64)
  // Both rows carry stale evidence for the opposite outcome. Only the
  // measured retry and the final failure on their own shards should count.
  const retry = { label, status: 'ran', durationMs: 100, notStored: reason,
    discardedTestKey: discarded, failedTestKey: failed, parts: { ms: { failedConfinement: 40 } } }
  const final = { label, status: 'failed', durationMs: 200,
    failedTestKey: failed, discardedTestKey: discarded }
  const parts = [
    shard(0, { results: [retry], counts: { ran: 1, hit: 0, failed: 0, skipped: 0 },
      notStored: [{ reason, count: 1 }] }),
    shard(1, { ok: false, results: [final], counts: { ran: 0, hit: 0, failed: 1, skipped: 0 }, notStored: [] })
  ]
  const config = { testGroups: new Set([parent]), testFiles: new Map([['pkg', new Map([
    [discarded, 'test/Retried.test.ts'], [failed, 'test/Final.test.ts']
  ])]]) }
  const read = shards => workspaceResults(2, shards, new Map(), config)
  for (const fingerprint of [failed, undefined]) {
    final.failedTestKey = fingerprint
    const result = read(parts)
    assert.deepEqual(read(parts.toReversed()), result)
    assert.equal(result.complete, true)
    assert.deepEqual([result.rows, result.ran, result.hit, result.failed, result.skipped], [2, 1, 0, 1, 0])
    assert.deepEqual(result.causes, [['confinement', 1]])
    assert.deepEqual(result.discardedGroups, [{ file: 'pkg/test/Retried.test.ts', ms: 40, shard: 0 }])
    assert.deepEqual(result.failedTests, fingerprint ? [{ file: 'pkg/test/Final.test.ts', ms: 200, shard: 1 }] : [])
    assert.deepEqual(result.discardedTests, [])
    assert.deepEqual(result.failedAttempts, [{ name: 'target', ms: 40, shard: 0 }])
    assert.deepEqual(result.failedShards, [{ shard: 1, count: 1, examples: [{ name: 'target', ms: 200, shard: 1 }] }])
    assert.doesNotMatch(JSON.stringify(result), /Batch|a{64}|b{64}/)
  }
})

test('grouped retry samples are distinct, bounded and independent of shard order', () => {
  const parent = '//pkg:unit'
  const reason = 'it passed, but failed when confined to its declared inputs'
  const files = new Map()
  const part = (index, times) => {
    const results = times.map((ms, i) => {
      const key = String(i).padStart(64, '0')
      files.set(key, 'test/' + i + '.test.ts')
      return { label: parent + '#test/group' + i + '.test.ts', durationMs: 100, status: 'ran', notStored: reason,
        discardedTestKey: key, parts: { ms: { failedConfinement: ms } } }
    })
    return shard(index, { results, counts: { ran: results.length, failed: 0, skipped: 0, hit: 0 },
      notStored: [{ reason, count: results.length }] })
  }
  const reports = [part(0, [12, 20, 60, 80, 60, 60]), part(1, [90, 10, 60])]
  const read = parts => workspaceResults(2, parts, new Map(), {
    testGroups: new Set([parent]), testFiles: new Map([['pkg', files]])
  })
  const expected = [[0, 90, 1], [3, 80, 0], [2, 60, 0], [4, 60, 0]]
    .map(([i, ms, shard]) => ({ file: 'pkg/test/' + i + '.test.ts', ms, shard }))
  assert.deepEqual(read(reports).discardedGroups, expected)
  assert.deepEqual(read(reports.toReversed()).discardedGroups, expected)
})

test('failing shards retain bounded names and exact counts even outside the global four', () => {
  const failed = (index, n) => ({
    index, report: {
      version: 1, shard: { index, count: 3 }, ok: false,
      results: Array.from({ length: n }, (_, i) => ({
        label: 'secret-' + i, status: 'failed', durationMs: i + 10 * index, error: 'runner text'
      })),
      counts: { ran: 0, hit: 0, failed: n, skipped: 0 }
    }
  })
  const reports = [failed(2, 8), failed(0, 1)]
  const names = new Map([['secret-0', 'Inventory'], ['secret-7', 'unsafe\nlabel']])
  const result = workspaceResults(3, reports, names)
  assert.equal(result.complete, false)
  assert.equal(result.failed, 9)
  assert.deepEqual(result.failures.map(f => f.ms), [27, 26, 25, 24])
  assert.deepEqual(result.failedShards, [
    { shard: 0, count: 1, examples: [{ shard: 0, ms: 0, name: 'Inventory' }] },
    { shard: 2, count: 8, examples: result.failures }
  ])
  assert.deepEqual(workspaceResults(3, reports.reverse(), names).failedShards, result.failedShards)
  assert.doesNotMatch(JSON.stringify(result), /secret|unsafe|runner text/)
})

test('multiple keys for one label are separate and the first run contributes time only', () => {
  const reports = [1, 2, 3, 4, 5].map((n, index) => ({
    index, report: {
      version: 1, shard: { index, count: 5 }, ok: true,
      results: [{ label: 'build', key: (n < 4 ? 'a' : 'b').repeat(64), status: 'ran', durationMs: n * 1000 }],
      counts: { ran: 1, hit: 0, failed: 0, skipped: 0 }
    }
  }))
  const result = workspaceResults(5, reports)
  assert.deepEqual(result.repeated, {
    groups: 2, extraRuns: 3, totalMs: 15000, largest: { name: 'target', runs: 2, ms: 9000 }
  })
  assert.equal(result.ran, 5)
})

test('a CI time budget includes the queue, never adds parallel job times and needs the entire first attempt', async () => {
  const stamp = seconds => new Date(epoch - seconds * 1000).toISOString().replace('.000Z', 'Z')
  const spec = { ...workflowSpec, requiredJobs: ['Build', 'Test'], budgetSeconds: 300 }
  const finished = { ...run, run_attempt: 1, status: 'completed', conclusion: 'success',
    created_at: stamp(310), updated_at: stamp(11) }
  const build = { ...job, run_attempt: 1, name: 'Build', conclusion: 'success', steps: [],
    started_at: stamp(280), completed_at: stamp(30) }
  const check = { ...build, name: 'Test', id: 8, started_at: stamp(260), completed_at: stamp(12) }
  const read = async (jobs, row = finished) => {
    const { reader, calls } = actions({ total_count: jobs.length, jobs }, row, spec)
    const result = await answer(reader)
    assert.ok(calls.length <= 2)
    assert.doesNotMatch(JSON.stringify(result), /do not echo|host.invalid/)
    return result.evidence[0]
  }
  const fast = await read([check, build])
  assert.equal(fast.status, 'pass')
  assert.match(fast.detail, /under 300s.*first job after 30s.*last job finished at 298s.*updated at 299s/)
  assert.match(fast.detail, /longest Build 250s/)
  assert.ok(fast.references.some(r => r.url.endsWith('/job/7')))
  const boundary = await read([build, { ...check, completed_at: stamp(10) }], { ...finished, updated_at: stamp(10) })
  assert.equal(boundary.status, 'fail')
  assert.match(boundary.detail, /missed.*last job finished at 300s/)
  for (const jobs of [[check], [check, check], [check, { ...build, run_attempt: 2 }], [check, { ...build, completed_at: stamp(290) }],
    [build, { ...check, started_at: stamp(400) }], [build, { ...check, name: 'do not echo' }],
    [build, { ...check, conclusion: 'skipped' }], [build, check, { ...check, id: 9 }]]) {
    assert.equal((await read(jobs)).status, 'partial')
  }
  for (const change of [{ run_attempt: 2 }, { created_at: 'bad' }, { updated_at: stamp(13) },
    { updated_at: stamp(1) }, { updated_at: stamp(-2) }, { conclusion: 'cancelled' }]) {
    assert.equal((await read([build, check], { ...finished, ...change })).status, 'partial')
  }
  assert.equal((await read([build, check], { ...finished, conclusion: 'failure' })).status, 'fail')
  const open = { ...run, status: 'pending', run_attempt: 1, created_at: stamp(300) }
  const active = { ...open, status: 'in_progress', created_at: stamp(290) }
  const running = { ...check, status: 'in_progress', conclusion: null, completed_at: null }
  const broken = { ...build, conclusion: 'failure' }
  const early = await read([running, broken], active)
  assert.equal(early.status, 'fail')
  assert.match(early.detail, /Required job failed.*age 290s.*Failed job · Build.*Running · Test for 260s/)
  assert.deepEqual(early.references.slice(1).map(r => [r.label, r.url.split('/').pop()]),
    [['Failed job · Build', '7'], ['Running job · Test', '8']])
  assert.equal((await read([broken, running], finished)).status, "partial")
  const terminal = await read([broken, check], finished)
  assert.equal(terminal.status, 'fail')
  assert.doesNotMatch(terminal.detail, /Running ·/)
  assert.match(early.detail, /first job after 10s.*280s since first start/)
  assert.match(terminal.detail, /first job after 30s.*last job finished at 298s/)
  const slowFailure = await read([broken, check], { ...finished, conclusion: 'failure', created_at: stamp(400) })
  assert.match(slowFailure.detail, /Required job failed.*first job after 120s.*last job finished at 388s/)
  const queued = { ...build, status: 'queued', conclusion: null, completed_at: null,
    started_at: stamp(289), created_at: stamp(263) }
  const waiting = await read([queued, running], active)
  assert.match(waiting.detail, /first job after 30s.*260s since first start.*oldest queued job 263s/)
  assert.doesNotMatch(waiting.detail, /first job after 1s/)
  const queuedOnly = await read([queued], active)
  assert.match(queuedOnly.detail, /oldest queued job 263s/)
  assert.doesNotMatch(queuedOnly.detail, /first job after|since first start/)
  for (const badClock of [stamp(291), stamp(-1), 'bad']) {
    const inconsistent = await read([{ ...queued, created_at: badClock }, running], active)
    assert.doesNotMatch(inconsistent.detail, /oldest queued job/)
  }
  for (const uncertainJob of [
    { ...broken, started_at: stamp(310) },
    { ...broken, completed_at: stamp(287) },
    { ...broken, status: 'in_progress', conclusion: null, completed_at: stamp(10) },
    { ...broken, started_at: 'missing' },
    { ...broken, conclusion: 'cancelled', steps: [], created_at: stamp(289) }
  ]) {
    assert.doesNotMatch((await read([uncertainJob, running], active)).detail, /first job after|since first start/)
  }
  assert.doesNotMatch((await read([broken], finished)).detail, /last job finished/)
  assert.doesNotMatch((await read([broken, { ...check, completed_at: stamp(1) }], finished)).detail, /last job finished/)
  const concurrent = await read([running, { ...running, name: 'Build', id: 7, started_at: stamp(270) }], active)
  assert.equal(concurrent.status, 'pending')
  assert.match(concurrent.detail, /Running · Build for 270s/)
  for (const jobs of [[{ ...broken, name: 'do not echo' }], [broken, { ...build, id: 9 }],
    [{ ...running, started_at: stamp(291) }], [{ ...running, completed_at: 'bad' }],
    [{ ...running, steps: job.steps, started_at: undefined }], [{ ...broken, conclusion: 'cancelled' }]]) {
    const uncertain = await read(jobs, active)
    assert.equal(uncertain.status, 'pending')
    assert.equal(uncertain.references.length, 1)
  }
  const stalled = await read([], open)
  assert.equal(stalled.status, 'fail')
  assert.match(stalled.detail, /missed.*pending.*age 300s.*No jobs reported/)
  assert.equal((await read([], { ...open, created_at: stamp(299) })).status, 'pending')
  assert.equal((await read([], { ...open, run_attempt: 2 })).status, 'partial')
  for (const fields of [{ budgetSeconds: 0 }, { budgetSeconds: 0.1 }, { budgetSeconds: 1e20 },
    { requiredJobs: undefined }, { activity: 'in_progress' }]) {
    assert.throws(() => actions({}, run, { ...spec, ...fields }), /Invalid workflow selector/)
  }
})

test('startup and planning use the same shard and never add independent maxima', () => {
  const timed = (index, start, plan) => shard(index, { parts: { ms: { start, plan, answer: 40000 } } })
  const a = timed(0, 12000, 22000)
  const b = timed(1, 4309.7, 40361.2)
  const summary = workspaceResults(2, [b, a])
  assert.equal(summary.preparation.shard, 1)
  assert.equal(summary.preparation.startMs, 4309.7)
  assert.equal(summary.preparation.planMs, 40361.2)
  assert.equal(summary.preparation.totalMs, 4309.7 + 40361.2)
  assert.equal(summary.preparation.detail, 'Longest startup and planning · shard 1 · 44.7s total · 4.3s startup · 40.4s planning')
  assert.deepEqual(workspaceResults(2, [a, b]).preparation, summary.preparation)
  assert.equal(workspaceResults(2, [timed(1, 2000, 32000), a]).preparation.shard, 0)
  const partial = workspaceResults(2, [a])
  assert.equal(partial.complete, false)
  assert.equal(partial.preparation.shard, 0)
  assert.match(workspaceResults(2, [timed(0, 0, 5)]).preparation.detail, /<0.1s total · 0s startup · <0.1s planning/)
  for (const legacy of [shard(1), shard(1, { parts: undefined })]) {
    assert.equal(workspaceResults(2, [a, legacy]).preparation, undefined)
  }
  for (const start of [-1, Infinity, NaN, 'privacy-marker', null, 604800001]) {
    assert.equal(workspaceResults(2, [timed(0, start, 200)]), undefined)
  }
})

test('npm rollout distinguishes immutable content, selected tags, and default exposure', async () => {
  const integrity = 'sha512-' + Buffer.alloc(64, 1).toString('base64')
  const names = ['@group/core', ...Array.from({ length: 11 }, (_, i) => 'cli-' + i)]
  const packages = names.map(name => ({ name, integrity }))
  const release = { version: '2.0.0-rc.1', tag: 'next', packages }
  let active = 0, peak = 0, calls = 0
  const faults = new Map()
  const get = async url => {
    const index = names.findIndex(n => url === 'https://registry.npmjs.org/' + n.replace('/', '%2f'))
    if (index < 0) throw Error('wrong destination')
    calls++
    peak = Math.max(++active, peak)
    await Promise.resolve()
    active--
    const fault = faults.get(index)
    if (fault === 'down') throw Error('provider-private')
    if (fault === 'absent') return new Response(null, { status: 404 })
    const version = '2.0.0-rc.1'
    const name = names[index]
    const dist = { integrity: fault === 'content' ? 'sha512-' + Buffer.alloc(64).toString('base64') : integrity }
    const versions = fault === 'missing' ? {} : { [version]: { name, version, dist } }
    if (fault === 'wrong') versions[version].name = 'another'
    const latest = fault === 'default' ? version : '1.0.0'
    return Response.json({ name, versions, 'dist-tags': { latest, next: fault === 'lag' ? latest : version } },
      fault === 'range' ? { headers: { 'content-range': 'bytes 0-1/10' } } : undefined)
  }
  let tick = epoch
  const rollout = npmRollout(info('rollout'), get, release, () => tick++)
  packages[0].name = 'changed'
  release.version = '3.0.0'
  const reader = createReader({ ...options([rollout]), now: () => tick })
  const first = await answer(reader)
  assert.equal(first.verdict, 'verified')
  assert.match(first.headline + first.evidence[0].detail, /2\.0\.0-rc\.1 .*integrity 12\/12 .*next 12\/12 .*latest 0\/12/)
  assert.ok(peak > 1 && peak <= 6)
  await answer(reader)
  assert.equal(calls, 12)
  faults.set(0, 'lag')
  faults.set(1, 'default')
  let row = (await answer(reader, true)).evidence[0]
  assert.equal(row.status, 'pending')
  assert.match(row.detail, /next 11\/12 .*latest 1\/12.*@group\/core/)
  for (const fault of ['down', 'range', 'wrong']) {
    faults.set(0, fault)
    row = (await answer(reader, true)).evidence[0]
    assert.equal(row.status, 'partial')
    assert.match(row.detail, /unknown 1/)
    assert.doesNotMatch(row.detail, /provider-private/)
  }
  faults.set(2, 'content')
  faults.set(3, 'missing')
  faults.set(4, 'absent')
  row = (await answer(reader, true)).evidence[0]
  assert.equal(row.status, 'fail')
  assert.match(row.detail, /integrity 8\/12 .*missing 2 .*mismatch 1 .*unknown 1/)
  assert.match(row.detail, /cli-1/)
  names.forEach((_, i) => faults.set(i, 'down'))
  row = (await answer(reader, true)).evidence[0]
  assert.equal(row.status, 'unavailable')
  const prior = calls
  await assert.rejects(rollout.read(AbortSignal.abort()))
  assert.equal(calls, prior)
})

test('npm rollout refuses unsafe or ambiguous release plans before I/O', () => {
  const entry = { name: 'test', integrity: 'sha512-' + Buffer.alloc(64).toString('base64') }
  const plan = { version: '1.0.0', tag: 'latest', packages: [entry] }
  for (const bad of [
    { version: 'latest' }, { tag: '1.0.0' }, { tag: '../path' }, { packages: [] },
    { packages: [entry, entry] }, { packages: [{ ...entry, name: 'a/b' }] },
    { packages: [{ ...entry, integrity: 'sha512-no' }] }, { packages: Array(501).fill(entry) }
  ]) assert.throws(() => npmRollout(info('rollout'), assert.fail, { ...plan, ...bad }), TypeError)
})

test('certificate evidence uses a verified fixed host and preserves the renewal margin across cached reads', async () => {
  let clock = epoch
  const boundary = epoch + 14 * 86400000
  let expiry = boundary + 100
  const check = tlsExpiry(info('cert'), async (host, signal) => {
    assert.equal(host, 'example.org')
    assert.ok(signal instanceof AbortSignal)
    if (expiry === null) throw new Error('private diagnostic')
    return expiry
  }, 14, () => clock)
  const reader = createReader({ ...options([check]), now: () => clock })
  for (const [offset, status] of [[100, 'pass'], [99, 'partial'], [0, 'partial'], [-1, 'fail']]) {
    expiry = boundary + offset + (++clock - epoch)
    const result = await answer(reader, true)
    assert.equal(result.evidence[0].status, status)
    assert.equal(result.evidence[0].detail, 'TLS expiry ' + new Date(expiry).toISOString() + ' · minimum 14d')
  }
  for (expiry of [undefined, null, 0, NaN, 9e15]) {
    const result = await answer(reader, true)
    assert.equal(result.verdict, 'unknown')
    assert.equal(result.evidence[0].status, 'unavailable')
    assert.match(result.evidence[0].detail, /^Last known:/)
    assert.doesNotMatch(JSON.stringify(result), /private diagnostic/)
  }
  for (const url of ['http://example.org', 'https://example.org:9000', 'https://u@example.org', 'https://example.org/?x']) {
    assert.throws(() => tlsExpiry({ ...info('cert'), url }, async () => epoch))
  }
  assert.throws(() => tlsExpiry(info('cert'), async () => epoch, 0))
})

const pushWindow = { repository: 'org/product', file: 'ci.yml', branch: 'topic/test' }
const pushRun = (id, fields = {}) => ({
  id, repository: { full_name: pushWindow.repository }, head_repository: { full_name: pushWindow.repository },
  path: '.github/workflows/ci.yml', head_branch: pushWindow.branch, event: 'push', head_sha: 'a'.repeat(40),
  created_at: '2025-12-31T23:55:00Z', status: 'completed', conclusion: 'cancelled', run_attempt: 1, ...fields
})
const historyPage = runs => Response.json({ total_count: runs.length, workflow_runs: runs })
const pushSource = get => githubPushHistory(info('recent'), get, pushWindow, now)

test('push history accounts for cancellations, retries, open work and unverifiable job pages', async () => {
  const seen = []
  let active = 0, peak = 0
  const source = pushSource(async url => {
    seen.push(url)
    if (seen.length === 1) {
      assert.equal(url, 'https://api.github.com/repos/org/product/actions/workflows/ci.yml/runs?branch=topic%2Ftest&per_page=10&event=push')
      return historyPage([
        pushRun(10, { status: 'pending', conclusion: null, name: 'do-not-copy' }),
        pushRun(9, { run_attempt: 2 }), pushRun(8), pushRun(7), pushRun(6), pushRun(5), pushRun(4),
        pushRun(3, { conclusion: 'success' }), pushRun(2, { conclusion: 'timed_out' }),
        pushRun(1, { conclusion: 'skipped' })
      ])
    }
    peak = Math.max(peak, ++active)
    await Promise.resolve()
    active--
    if (url.endsWith('/9/attempts/2/jobs?per_page=1')) return Response.json({ total_count: 0, jobs: [] })
    if (url.includes('/8/')) return Response.json({ total_count: 2, jobs: [
      { id: 900, run_id: 8, run_attempt: 1, head_sha: 'a'.repeat(40), name: 'do-not-copy' }
    ] })
    if (url.includes('/7/')) throw Error('do-not-copy')
    if (url.includes('/6/')) return Response.json({ total_count: 0, jobs: [] }, { status: 206 })
    if (url.includes('/5/')) return Response.json({ total_count: 2, jobs: [] })
    return Response.json({ total_count: 1, jobs: [{ id: 700, run_id: 4, run_attempt: 2, head_sha: 'a'.repeat(40) }] })
  })
  const reader = createReader(options([source]))
  const result = await answer(reader)
  assert.equal(result.verdict, 'blocked')
  const row = result.evidence[0]
  assert.match(row.detail, /1 successful, 1 failed, 1 open, 1 other/)
  assert.match(row.detail, /6 cancelled \(1 with no jobs listed, 1 with jobs listed, 4 unknown\)/)
  assert.match(row.detail, /Oldest open run created 300s ago/)
  assert.equal(row.references.length, 10)
  assert.equal(row.references[1].url, 'https://github.com/org/product/actions/runs/9/attempts/2')
  assert.equal(row.references[3].label, 'Run 7 · aaaaaaaaaa · cancelled · job count unknown')
  assert.equal(row.subject, undefined)
  assert.doesNotMatch(JSON.stringify(result), /do-not-copy/)
  assert.deepEqual(await answer(reader), result)
  assert.equal(peak, 3)
  assert.equal(seen.length, 7)
})

test('push history validates every row before following any attempt, including on failed refresh', async () => {
  let calls = 0
  let page = () => historyPage([pushRun(11, { conclusion: 'success' })])
  let clock = epoch
  const read = githubPushHistory(info('recent'), async () => { calls++; return page() }, pushWindow, () => clock)
  const reader = createReader({ ...options([read]), now: () => clock })
  assert.equal((await answer(reader)).verdict, 'verified')
  for (const invalid of [
    { repository: { full_name: 'other/project' } }, { head_repository: {} }, { path: '../ci.yml' },
    { head_branch: 'wrong' }, { event: 'pull_request' }, { id: 12 }, { head_sha: '../foo' },
    { created_at: '2026-01-01T00:00:01Z' }, { created_at: '2025-12-31T23:59:00Z' },
    { status: 'queued' }, { status: 'completed', conclusion: 'private' }, { run_attempt: 0 }
  ]) {
    const before = calls
    page = () => historyPage([pushRun(12), pushRun(13, invalid)])
    const result = await answer(reader, true)
    assert.equal(result.verdict, 'unknown')
    assert.match(result.evidence[0].detail, /^Last known:/)
    assert.equal(result.evidence[0].references, undefined)
    assert.equal(calls, before + 1)
  }
  page = () => Response.json({ total_count: 9, workflow_runs: [pushRun(12)] })
  assert.equal((await answer(reader, true)).verdict, 'unknown')
  clock++
  page = () => historyPage([])
  assert.equal((await answer(reader, true)).evidence[0].status, 'partial')
  clock++
  page = () => historyPage([pushRun(8, { status: 'queued', conclusion: null })])
  assert.equal((await answer(reader, true)).evidence[0].status, 'pending')
  clock++
  page = () => historyPage([pushRun(4, { conclusion: 'neutral' })])
  assert.equal((await answer(reader, true)).evidence[0].status, 'partial')
  assert.throws(() => githubPushHistory(info('recent'), fetch, { ...pushWindow, file: 'bad/ci.yml' }))
})

function trial() {
  const history = ['1', '2', '3'].map(c => c.repeat(40))
  const expected = { repository: 'example/project', job: 'ci.yml:build', history }
  const jobs = { total: 1, replayed: 1 }
  const run = (hit = 0) => ({
    ok: true, counts: { hit, ran: 3 - hit, failed: 0, skipped: 0 }, wallMs: 100
  })
  const report = {
    version: 1, repository: expected.repository, jobs, flaky: 0, mismatches: 0, speedup: 999,
    firstRun: { commit: history[0], baselineMs: 300, normalMs: 280 },
    asked: { jobs: [expected.job], needed: [], notAsked: 4 },
    commits: history.slice(1).map(commit => ({ commit, jobs, baseline: run(), normal: run(2), mismatches: [] }))
  }
  return { expected, report }
}

test('single job replay counts only measured pairs and never relies on a saved speedup', () => {
  const { expected, report } = trial()
  assert.deepEqual(replayResults(expected, report), {
    expected: 2, pairs: 2, passed: 2, bothFailed: 0, disputed: 0, hits: 4, ran: 2, skipped: 0,
    stopped: false, flaky: 0, otherJobs: 4, incomplete: false, headPassed: true
  })
  report.stopped = 'private'
  report.commits.pop()
  const pair = report.commits[0]
  for (const run of [pair.baseline, pair.normal]) {
    run.ok = false
    run.counts = { hit: 0, ran: 1, failed: 1, skipped: 1 }
    run.failures = [{ reason: 'private' }]
  }
  const result = replayResults(expected, report)
  assert.deepEqual(result, {
    expected: 2, pairs: 1, passed: 0, bothFailed: 1, disputed: 0, hits: 0, ran: 1, skipped: 1,
    stopped: true, flaky: 0, otherJobs: 4, incomplete: true, headPassed: false
  })
  assert.doesNotMatch(JSON.stringify(result), /private|999|speedup/)
})

test('replay never credits disputed, skipped or missing work as a clean trial', () => {
  const { expected, report } = trial()
  const pair = report.commits[1]
  pair.normal.ok = false
  pair.normal.counts = { hit: 1, ran: 1, failed: 1, skipped: 0 }
  const disagreement = replayResults(expected, report)
  assert.equal(disagreement.disputed, 1)
  assert.equal(disagreement.headPassed, false)
  pair.normal = pair.baseline
  pair.mismatches.push({ reason: 'private' })
  assert.equal(replayResults(expected, report), undefined)
  report.mismatches = 1
  assert.equal(replayResults(expected, report).disputed, 1)
  pair.mismatches = []
  report.mismatches = 0
  pair.normal.counts = { hit: 0, ran: 2, failed: 0, skipped: 1 }
  assert.equal(replayResults(expected, report).incomplete, true)
  assert.equal(replayResults(expected, report).headPassed, false)
  pair.normal.counts = { hit: 0, ran: 3, failed: 0, skipped: 0 }
  report.notReplayed = ['private']
  assert.equal(replayResults(expected, report).incomplete, true)
})

test('replay rejects misbound history, scope and contradictory or unsafe totals', () => {
  for (const mutate of [
    r => { r.repository = 'wrong' }, r => { r.version = 2 }, r => { r.asked.needed = ['other'] },
    r => { r.asked.jobs = ['ci.yml:other'] }, r => { r.asked.notAsked = -1 },
    r => { r.jobs = { total: 2, replayed: 1 } }, r => { r.firstRun.normalMs = null },
    r => { r.firstRun.commit = r.commits[0].commit }, r => r.commits.reverse(),
    r => { r.commits[0].normal.counts.hit = 0 }, r => { r.commits[0].normal.counts.failed = 1 },
    r => { r.commits[0].normal.counts.ran = -1 }, r => { r.commits[0].baseline.counts.ran = Infinity },
    r => { r.commits[0].jobs = null }, r => { r.commits[0].notRead = 'malformed' },
    r => { r.commits[0].normal.ok = false }, r => { r.commits = [] }
  ]) {
    const { expected, report } = trial()
    mutate(report)
    assert.equal(replayResults(expected, report), undefined, String(mutate))
  }
  const { expected, report } = trial()
  expected.history[2] = expected.history[1]
  report.commits[1].commit = report.commits[0].commit
  assert.equal(replayResults(expected, report), undefined)
})

test('a clean replay head preserves earlier failures, omissions and disputes', () => {
  const failed = { ok: false, counts: { hit: 0, ran: 2, failed: 1, skipped: 0 }, wallMs: 100 }
  const skipped = { ok: true, counts: { hit: 1, ran: 1, failed: 0, skipped: 1 }, wallMs: 100 }
  const headOnly = {
    expected: 2, pairs: 2, passed: 1, bothFailed: 0, disputed: 0, hits: 4, ran: 2, skipped: 0,
    stopped: false, flaky: 0, otherJobs: 4, incomplete: false, headPassed: true
  }
  for (const [name, prior, totals, outcome] of [
    ['reported mismatch', { mismatches: [{ reason: 'private' }] }, { mismatches: 1 }, { disputed: 1 }],
    ['baseline failed', { baseline: failed }, {}, { disputed: 1 }],
    ['both failed', { baseline: failed, normal: failed }, {}, { bothFailed: 1, hits: 2, ran: 3 }],
    ['normal skipped', { normal: skipped }, {}, { incomplete: true, hits: 3, skipped: 1 }],
    ['omitted step', { notReplayed: ['private'] }, {}, { incomplete: true }],
    ['flaky run', {}, { flaky: 1 }, { passed: 2, flaky: 1 }]
  ]) {
    const { expected, report } = trial()
    Object.assign(report.commits[0], prior)
    Object.assign(report, totals)
    assert.deepEqual(replayResults(expected, report), { ...headOnly, ...outcome }, name)
  }
})
