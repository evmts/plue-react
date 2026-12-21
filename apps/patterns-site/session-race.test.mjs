// Concurrency checks for SessionCore: every read-verify-write of the session
// record is one critical section, and no section waits on the browser.
import assert from "node:assert/strict"
import { test } from "node:test"
import { SessionCore, flowRevision, parseToken } from "./session-core.mjs"

const SESSION_ID = "0123456789abcdef01234567"
const LIMIT = { timeout: 20_000 }

function mulberry32(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// Storage that hands out detached copies and yields for a seeded number of
// turns, the way Durable Object storage does. Stale writers overwrite here
// unless the core serializes them.
function createStorage(seed) {
  const store = new Map()
  const rng = mulberry32(seed)
  const pause = async () => {
    const turns = Math.floor(rng() * 3)
    if (turns === 1) await Promise.resolve()
    if (turns === 2) await new Promise(resolve => setImmediate(resolve))
  }
  return {
    store,
    storage: {
      get: async key => { await pause(); return structuredClone(store.get(key)) },
      put: async (key, value) => { const copy = structuredClone(value); await pause(); store.set(key, copy) },
      deleteAll: async () => { await pause(); store.clear() },
      setAlarm: async () => { await pause() }
    }
  }
}

async function createWorld(seed = 1) {
  const { store, storage } = createStorage(seed)
  const sockets = []
  const authed = new WeakSet()
  const core = new SessionCore(storage, {
    getSockets: () => sockets,
    isAuthenticated: ws => authed.has(ws),
    markAuthenticated: ws => authed.add(ws)
  })
  const created = await core.init({ sessionId: SESSION_ID, seededByAgent: true })
  const mcpSecret = parseToken(created.mcpToken, "pms").secret
  const browserSecret = parseToken(created.browserToken, "pmb").secret
  const outcome = promise => promise.then(
    value => ({ ok: true, value }),
    error => ({ ok: false, code: error.code ?? `threw: ${error.message}` })
  )

  // A protocol-level tab. Command frames queue until the test answers them.
  const tab = { flow: structuredClone(created.flow), socket: null, inbox: [], waiters: [] }
  const tabState = () => ({ flow: tab.flow, ui: { agent: { paused: false } } })

  return {
    core,
    tab,
    created,
    mcpSecret,
    browserSecret,
    baseRevision: await flowRevision(created.flow),
    record: () => store.get("session"),
    invoke: (command, args = {}, secret = mcpSecret) => outcome(core.invokeFromMcp(secret, command, args)),
    rename: (name, expectedRevision, secret = mcpSecret) =>
      outcome(core.invokeFromMcp(secret, "rename_workflow", { name, expectedRevision })),
    revoke: () => outcome(core.revoke(browserSecret)),
    rotate: () => outcome(core.rotateMcpToken(browserSecret)),
    async connect() {
      const socket = {
        closed: null,
        ready: null,
        send(raw) {
          const msg = JSON.parse(raw)
          if (msg.type === "ready") socket.ready = msg
          if (msg.type !== "command") return
          const waiter = tab.waiters.shift()
          if (waiter) waiter(msg)
          else tab.inbox.push(msg)
        },
        close(code) { socket.closed = code }
      }
      sockets.push(socket)
      tab.socket = socket
      await core.handleSocketMessage(socket, JSON.stringify({
        type: "auth", token: created.browserToken, claim: false, state: tabState()
      }))
      assert.ok(socket.ready, "tab authenticated")
    },
    nextFrame: () => tab.inbox.length
      ? Promise.resolve(tab.inbox.shift())
      : new Promise(resolve => tab.waiters.push(resolve)),
    // Applies the rename in the tab without the stale check and reports it.
    // Synchronous up to the core's own first await.
    apply(frame) {
      tab.flow = { ...tab.flow, name: frame.args.name }
      return core.handleSocketMessage(tab.socket, JSON.stringify({
        type: "result", id: frame.id, ok: true, result: { name: tab.flow.name, flow: tab.flow }, state: tabState()
      }))
    },
    // Answers the way the bridge does: the tab's live draft decides staleness.
    async answer(frame) {
      if (typeof frame.base === "string" && await flowRevision(tab.flow) !== frame.base) {
        return core.handleSocketMessage(tab.socket, JSON.stringify({
          type: "result", id: frame.id, ok: false, code: "stale_flow", state: tabState()
        }))
      }
      return this.apply(frame)
    }
  }
}

test("two offline renames pinned to one revision: exactly one lands, the other is stale_flow", LIMIT, async () => {
  for (let seed = 1; seed <= 25; seed++) {
    const world = await createWorld(seed)
    const settled = await Promise.allSettled([
      world.core.invokeFromMcp(world.mcpSecret, "rename_workflow", { name: "First edit", expectedRevision: world.baseRevision }),
      world.core.invokeFromMcp(world.mcpSecret, "rename_workflow", { name: "Second edit", expectedRevision: world.baseRevision })
    ])
    const fulfilled = settled.filter(entry => entry.status === "fulfilled")
    const rejected = settled.filter(entry => entry.status === "rejected")
    assert.equal(fulfilled.length, 1, `seed ${seed}: one write lands`)
    assert.equal(rejected.length, 1, `seed ${seed}: one write is refused`)
    assert.equal(rejected[0].reason.code, "stale_flow", `seed ${seed}`)

    // Sections are FIFO, so the first caller wins and its edit survives.
    assert.equal(settled[0].status, "fulfilled", `seed ${seed}`)
    const record = world.record()
    assert.equal(record.flow.name, "First edit", `seed ${seed}: first edit kept`)
    assert.equal(record.past.length, 1, `seed ${seed}: one history entry`)
    assert.equal(JSON.parse(record.past[0]).name, world.created.flow.name)
    assert.equal(fulfilled[0].value.revision, await flowRevision(record.flow))
    assert.equal(record.agentReadHash, fulfilled[0].value.revision)
  }
})

test("many concurrent pinned writers: one winner, no lost or duplicated history", LIMIT, async () => {
  const world = await createWorld(7)
  const names = Array.from({ length: 12 }, (_, i) => `Writer ${i}`)
  const results = await Promise.all(names.map(name => world.rename(name, world.baseRevision)))
  assert.deepEqual(results.map(r => r.ok ? "ok" : r.code), ["ok", ...names.slice(1).map(() => "stale_flow")])
  assert.equal(world.record().flow.name, "Writer 0")
  assert.equal(world.record().past.length, 1)
})

test("revoke queued behind a write: the write lands, then the session is gone", LIMIT, async () => {
  for (let seed = 1; seed <= 10; seed++) {
    const world = await createWorld(seed)
    const [write, revoked] = await Promise.all([world.rename("Kept until revoke", world.baseRevision), world.revoke()])
    assert.equal(write.ok, true, `seed ${seed}`)
    assert.equal(write.value.name, "Kept until revoke")
    assert.deepEqual(revoked, { ok: true, value: true })
    assert.equal(world.record(), undefined, `seed ${seed}: record deleted`)
    assert.equal((await world.invoke("get_studio_state")).code, "unauthorized")
  }
})

test("write queued behind a revoke is unauthorized and cannot recreate the session", LIMIT, async () => {
  for (let seed = 1; seed <= 10; seed++) {
    const world = await createWorld(seed)
    const [revoked, write, read, rotated, again] = await Promise.all([
      world.revoke(),
      world.rename("After revoke", world.baseRevision),
      world.invoke("get_studio_state"),
      world.rotate(),
      world.revoke()
    ])
    assert.deepEqual(revoked, { ok: true, value: true }, `seed ${seed}`)
    assert.equal(write.code, "unauthorized", `seed ${seed}`)
    assert.equal(read.code, "unauthorized", `seed ${seed}`)
    assert.equal(rotated.code, "unauthorized", `seed ${seed}`)
    assert.deepEqual(again, { ok: true, value: false }, `seed ${seed}`)
    assert.equal(world.record(), undefined, `seed ${seed}: nothing written after revoke`)
    assert.equal(await world.core.verifyMcpSecret(world.mcpSecret), null)
  }
})

test("rotation racing a write: the old token stops at the rotation, the new token must read first", LIMIT, async () => {
  const world = await createWorld(3)
  const [before, rotated, after] = await Promise.all([
    world.rename("Before rotation", world.baseRevision),
    world.rotate(),
    world.rename("After rotation")
  ])
  assert.equal(before.ok, true)
  assert.equal(rotated.ok, true)
  assert.equal(after.code, "unauthorized")
  assert.equal(world.record().flow.name, "Before rotation")
  assert.equal(world.record().agentReadHash, null)

  const next = parseToken(rotated.value.mcpToken, "pms").secret
  assert.equal((await world.rename("Unread write", undefined, next)).code, "stale_flow")
  const read = await world.invoke("get_studio_state", {}, next)
  const [won, lost] = await Promise.all([
    world.rename("New token edit", read.value.revision, next),
    world.rename("New token loser", read.value.revision, next)
  ])
  assert.equal(won.ok, true)
  assert.equal(lost.code, "stale_flow")
  assert.equal(world.record().flow.name, "New token edit")
})

// Reference model: the same operations applied one at a time in call order.
// A revision names flow content and only names change here, so the model
// tracks revisions as names.
function createModel(initialName) {
  const state = { alive: true, token: true, seen: initialName, name: initialName, history: [] }
  const authorized = () => state.alive && state.token
  const write = (name, pinned) => {
    if (!authorized()) return "unauthorized"
    const base = state.seen !== null && (!pinned || state.seen === initialName) ? state.seen : ""
    if (base !== state.name) return "stale_flow"
    state.history.push(state.name)
    state.name = name
    state.seen = name
    return "ok"
  }
  return {
    state,
    step(op) {
      switch (op.kind) {
        case "pinned": return write(op.name, true)
        case "latest": return write(op.name, false)
        case "read":
          if (!authorized()) return "unauthorized"
          state.seen = state.name
          return "ok"
        case "peek": return authorized() ? "ok" : "unauthorized"
        case "rotate":
          if (!state.alive) return "unauthorized"
          state.token = false
          state.seen = null
          return "ok"
        case "revoke":
          if (!state.alive) return "false"
          state.alive = false
          return "ok"
        default: throw new Error(`unknown op ${op.kind}`)
      }
    }
  }
}

function launch(world, op) {
  switch (op.kind) {
    case "pinned": return world.rename(op.name, world.baseRevision)
    case "latest": return world.rename(op.name)
    case "read": return world.invoke("get_studio_state")
    case "peek": return world.invoke("get_studio_state", { peek: true })
    case "rotate": return world.rotate()
    case "revoke": return world.revoke()
    default: throw new Error(`unknown op ${op.kind}`)
  }
}

// Starts every operation in the same turn and requires the outcomes and the
// stored record to match the serial model.
async function checkLinearizable(kinds, seed) {
  const label = `[${kinds.join(", ")}] seed ${seed}`
  const world = await createWorld(seed)
  const ops = kinds.map((kind, i) => ({ kind, name: `edit ${i}` }))
  const model = createModel(world.created.flow.name)
  const expected = ops.map(op => model.step(op))
  const settled = await Promise.all(ops.map(op => launch(world, op)))
  const actual = settled.map(r => r.ok ? (r.value === false ? "false" : "ok") : r.code)
  assert.deepEqual(actual, expected, label)

  const record = world.record()
  if (!model.state.alive) {
    assert.equal(record, undefined, `${label}: revoked session stays deleted`)
    return
  }
  assert.equal(record.flow.name, model.state.name, `${label}: last accepted edit is stored`)
  assert.deepEqual(record.past.map(entry => JSON.parse(entry).name), model.state.history, `${label}: history`)
  assert.equal(
    record.agentReadHash,
    model.state.seen === null ? null : await flowRevision(record.flow),
    `${label}: read revision`
  )
  settled.forEach((r, i) => {
    if (r.ok && (ops[i].kind === "pinned" || ops[i].kind === "latest")) {
      assert.equal(r.value.name, ops[i].name, `${label}: writer sees its own edit`)
    }
  })
}

test("bounded exhaustive: every concurrent schedule of up to 3 operations matches the serial model", LIMIT, async () => {
  const kinds = ["pinned", "latest", "read", "peek", "rotate", "revoke"]
  let sequences = [[]]
  let checked = 0
  for (let length = 1; length <= 3; length++) {
    sequences = sequences.flatMap(prefix => kinds.map(kind => [...prefix, kind]))
    for (const sequence of sequences) {
      for (const seed of [1, 2, 3]) {
        await checkLinearizable(sequence, seed)
        checked++
      }
    }
  }
  assert.equal(checked, (6 + 36 + 216) * 3)
})

test("seeded property: random concurrent bursts match the serial model", LIMIT, async () => {
  const kinds = ["pinned", "latest", "latest", "latest", "read", "peek", "rotate", "revoke"]
  for (let seed = 100; seed < 260; seed++) {
    const rng = mulberry32(seed)
    const length = 4 + Math.floor(rng() * 7)
    const sequence = Array.from({ length }, () => kinds[Math.floor(rng() * kinds.length)])
    await checkLinearizable(sequence, seed)
  }
})

test("concurrent browser writes leave in call order and the tab refuses the stale one", LIMIT, async () => {
  const world = await createWorld(5)
  await world.connect()
  const calls = Promise.all([
    world.rename("Tab first", world.baseRevision),
    world.rename("Tab second", world.baseRevision)
  ])
  const first = await world.nextFrame()
  const second = await world.nextFrame()
  assert.deepEqual([first.args.name, second.args.name], ["Tab first", "Tab second"])
  assert.deepEqual([first.base, second.base], [world.baseRevision, world.baseRevision])
  await world.answer(first)
  await world.answer(second)

  const [won, lost] = await calls
  assert.equal(won.ok, true)
  assert.equal(won.value.browserConnected, true)
  assert.equal(lost.code, "stale_flow")
  const record = world.record()
  assert.equal(record.flow.name, "Tab first")
  assert.equal(world.tab.flow.name, "Tab first")
  assert.equal(won.value.revision, await flowRevision(world.tab.flow))
  assert.equal(record.agentReadHash, won.value.revision)
  assert.equal(world.core.pending.size, 0)
})

test("no lock is held while the tab works: rotation, tab state and another command proceed", LIMIT, async () => {
  const world = await createWorld(9)
  await world.connect()
  const held = world.rename("Held in tab", world.baseRevision)
  const frame = await world.nextFrame()

  // Each of these would hang if the in-flight command still owned the lock.
  const peek = world.invoke("get_studio_state", { peek: true })
  const peekFrame = await world.nextFrame()
  await world.core.handleSocketMessage(world.tab.socket, JSON.stringify({
    type: "state", syncVersion: world.record().agentVersion, state: { flow: world.tab.flow, ui: {} }
  }))
  const rotated = await world.rotate()
  assert.equal(rotated.ok, true)
  assert.equal(world.core.pending.size, 2)

  // The tab finishes both. Its draft is kept. The rotated-out token gets
  // neither result nor a read mark.
  await world.apply(frame)
  await world.core.handleSocketMessage(world.tab.socket, JSON.stringify({
    type: "result", id: peekFrame.id, ok: true, result: { name: world.tab.flow.name, flow: world.tab.flow }
  }))
  assert.equal((await held).code, "unauthorized")
  assert.equal((await peek).code, "unauthorized")
  const record = world.record()
  assert.equal(record.flow.name, "Held in tab")
  assert.equal(record.agentReadHash, null)
  assert.equal(world.core.pending.size, 0)

  const next = parseToken(rotated.value.mcpToken, "pms").secret
  const read = world.invoke("get_studio_state", {}, next)
  const readFrame = await world.nextFrame()
  await world.core.handleSocketMessage(world.tab.socket, JSON.stringify({
    type: "result", id: readFrame.id, ok: true, result: { name: world.tab.flow.name, flow: world.tab.flow }
  }))
  assert.equal((await read).value.revision, await flowRevision(world.tab.flow))
  assert.equal(world.record().agentReadHash, await flowRevision(world.tab.flow))
})

test("revoke during an in-flight browser write fails it and a late result changes nothing", LIMIT, async () => {
  const world = await createWorld(11)
  await world.connect()
  const write = world.rename("Never delivered", world.baseRevision)
  const frame = await world.nextFrame()

  assert.deepEqual(await world.revoke(), { ok: true, value: true })
  assert.equal((await write).code, "browser_disconnected")
  assert.equal(world.tab.socket.closed, 4000)
  assert.equal(world.record(), undefined)
  assert.equal(world.core.pending.size, 0)

  await world.apply(frame)
  assert.equal(world.record(), undefined, "late result does not recreate the session")
})

test("a browser result that loses the race to revoke is refused and stores nothing", LIMIT, async () => {
  for (let seed = 1; seed <= 10; seed++) {
    const world = await createWorld(seed)
    await world.connect()
    const write = world.rename("Raced result", world.baseRevision)
    const frame = await world.nextFrame()

    // The result claims its pending entry first, then queues behind revoke.
    const revoked = world.revoke()
    const delivered = world.apply(frame)
    assert.deepEqual(await revoked, { ok: true, value: true }, `seed ${seed}`)
    await delivered
    assert.equal((await write).code, "unauthorized", `seed ${seed}`)
    assert.equal(world.record(), undefined, `seed ${seed}`)
    assert.equal(world.core.pending.size, 0, `seed ${seed}`)
  }
})

test("a browser result that wins the race to revoke is delivered before the session is deleted", LIMIT, async () => {
  const world = await createWorld(13)
  await world.connect()
  const write = world.rename("Landed first", world.baseRevision)
  const frame = await world.nextFrame()

  // Revoke the moment the result's section has joined the queue.
  const idle = world.core.tail
  const delivered = world.apply(frame)
  while (world.core.tail === idle) await new Promise(resolve => setImmediate(resolve))
  const revoked = world.revoke()
  await delivered
  const result = await write
  assert.equal(result.ok, true)
  assert.equal(result.value.name, "Landed first")
  assert.deepEqual(await revoked, { ok: true, value: true })
  assert.equal(world.record(), undefined)
})

test("a failed section does not block the queue and leaves the record untouched", LIMIT, async () => {
  const world = await createWorld(17)
  const [bad, unknown, good] = await Promise.all([
    world.rename("", world.baseRevision),
    world.invoke("no_such_command"),
    world.rename("Still works", world.baseRevision)
  ])
  assert.equal(bad.ok, false)
  assert.equal(unknown.code, "unknown_command")
  assert.equal(good.ok, true)
  assert.equal(world.record().flow.name, "Still works")
  assert.equal(world.record().past.length, 1)
})
