import { BrowserCollectionCoordinator } from "@tanstack/browser-db-sqlite-persistence"
import { createCollection, type SyncConfig, withAcceptedReceipt } from "@tanstack/db"
import { Cause, Effect, Exit, Fiber } from "effect"
import { expect, onTestFinished, test } from "vitest"
import { ElectricCollection } from "../src/index.ts"
import { eviction, resetToken } from "../src/internal/Eviction.ts"

const request = "smithers:electric:evict"
const ready = "smithers:electric:writer"
const id = "notes"
const fail = (cause: unknown) => new ElectricCollection.SyncFailed({ cause })
const unexpected = () => {
  throw new Error("unexpected restore or write")
}
const watcher = { begin: unexpected, truncate: unexpected, commit: unexpected }

// Use the database's transaction and metadata controls. Tests can delay the receipt independently of acceptance.
const writer = () => {
  type Row = { id: string }
  let controls!: Parameters<SyncConfig<Row>["sync"]>[0]
  const db = createCollection<Row>({
    id,
    getKey: (row) => row.id,
    sync: {
      sync(params) {
        controls = params
        params.begin()
        params.write({ type: "insert", value: { id: "old" } })
        params.commit()
        params.markReady()
      }
    }
  })
  db.startSyncImmediate()
  onTestFinished(() => db.cleanup())
  return { db, controls }
}

const device = () => {
  const dbName = crypto.randomUUID()
  const coordinator = new BrowserCollectionCoordinator({ dbName })
  const peer = new BrowserCollectionCoordinator({ dbName })
  const messages: Array<unknown> = []
  const off = peer.subscribe(id, ({ payload }) => messages.push(payload))
  const send = (payload: unknown) =>
    peer.publish(id, { v: 1, dbName, collectionId: id, senderId: peer.getNodeId(), ts: 42, payload })
  const sessions: Array<string> = []
  const incoming: Array<unknown> = []
  const offIncoming = coordinator.subscribe(id, ({ payload }) => incoming.push(payload))
  const reset = eviction({
    id,
    coordinator,
    start: () => sessions.push("start"),
    stop: () => sessions.push("stop"),
    failure: fail
  })
  onTestFinished(() => {
    reset.close()
    offIncoming()
    off()
    peer.dispose()
    coordinator.dispose()
  })
  return { reset, send, messages, sessions, incoming, peerId: peer.getNodeId() }
}

test("a writer joins concurrent requests, acknowledges after visibility and ignores redelivery", async () => {
  const { db, controls } = writer()
  const { reset, send, messages, sessions, incoming, peerId } = device()
  let release!: () => void
  const visible = new Promise<void>((resolve) => {
    release = resolve
  })
  let writes = 0
  const holding = {
    ...controls,
    commit: () => {
      writes++
      return withAcceptedReceipt(visible, controls.commit())
    }
  }
  reset.attach(holding)
  await expect.poll(() => messages).toMatchObject([{ type: ready }])
  send({ type: request }) // Previous versions sent no token.
  await expect.poll(() => writes).toBe(1)
  const token = `${peerId}:42`
  expect(controls.metadata!.collection.get(resetToken)).toBe(token)
  expect(controls.metadata!.collection.get("electric:resume")).toMatchObject({ kind: "reset" })
  expect(db.size).toBe(0)
  reset.installed(token)
  send({ type: request, token: "second" })
  // An attachment while the original receipt is pending cannot start another write.
  reset.detach()
  reset.attach(holding)
  send({ type: request, token: "third" })
  // Use a second channel subscriber as a delivery barrier for the preceding requests.
  await expect.poll(() => incoming).toHaveLength(3)
  await expect.poll(() => messages).toHaveLength(2)
  expect(messages).toMatchObject([{ type: ready }, { type: ready }])
  expect(sessions).toEqual(["start", "stop", "stop"])
  release()
  await expect.poll(() => messages.slice(2)).toEqual(
    [token, "second", "third"].map((token) => ({ type: resetToken, token, ok: true }))
  )
  controls.begin()
  controls.write({ type: "insert", value: { id: "new" } })
  await controls.commit()
  send({ type: request, token })
  await expect.poll(() => messages).toHaveLength(6)
  expect(messages.at(-1)).toEqual({ type: resetToken, token, ok: true })
  expect(db.has("new")).toBe(true)
  expect(writes).toBe(1)
  expect(sessions).toEqual(["start", "stop", "stop", "start"])
})

test.each(["acknowledged", "rejected", "installed", "promoted"])(
  "a watcher retries the same token when a writer arrives and completes once (%s)",
  async (outcome) => {
    const { reset, send, messages, sessions } = device()
    reset.attach(watcher)
    const waiting = Effect.runFork(reset.evict(unexpected))
    await expect.poll(() => messages).toMatchObject([{ type: request, token: expect.any(String) }])
    const first = messages[0]
    if (!first || typeof first !== "object" || !("token" in first)) throw new Error("Missing request token")
    const { token } = first
    reset.installed("unrelated")
    send({ type: resetToken, token: "stale", ok: true })
    send({ type: ready })
    await expect.poll(() => messages).toEqual([first, first])
    expect(waiting.pollUnsafe()).toBeUndefined()
    if (outcome === "promoted") {
      const { controls, db } = writer()
      controls.begin()
      controls.metadata!.collection.set(resetToken, token)
      await controls.commit()
      reset.detach()
      reset.attach(controls)
      expect(db.has("old")).toBe(true)
    } else if (outcome === "installed") {
      reset.installed(token)
    } else {
      send({ type: resetToken, token, ok: outcome === "acknowledged" })
    }
    const result = await Effect.runPromise(Fiber.await(waiting).pipe(Effect.timeout("3 seconds")))
    if (outcome === "rejected") {
      expect(Exit.isFailure(result) && Cause.squash(result.cause)).toMatchObject({
        _tag: "SyncFailed",
        cause: { message: "Writer rejected reset" }
      })
      expect(sessions).toEqual(["start", "stop"])
    } else {
      expect(Exit.isSuccess(result)).toBe(true)
      expect(sessions.filter((action) => action === "start")).toHaveLength(2)
    }
  }
)

test.each(["stop", "start", "commit", "restore", "coordinator"])(
  "a %s failure ends eviction with a SyncFailed defect",
  async (stage) => {
    const { controls } = writer()
    const fault = new Error(stage)
    let started = false
    const reset = eviction({
      id,
      coordinator: undefined,
      failure: fail,
      start() {
        if (started && stage === "start") throw fault
        started = true
      },
      stop() {
        if (stage === "stop") throw fault
      }
    })
    if (stage === "coordinator") reset.attach(watcher)
    else if (stage !== "restore") {
      reset.attach({ ...controls, commit: () => stage === "commit" ? Promise.reject(fault) : controls.commit() })
    }
    const result = await Effect.runPromiseExit(reset.evict(() => {
      throw fault
    }))
    expect(Exit.isFailure(result) && Cause.squash(result.cause)).toMatchObject({
      _tag: "SyncFailed",
      cause: stage === "coordinator" ? { message: "No coordinator for a watching collection" } : fault
    })
    reset.close()
  }
)

test("closing during a device commit interrupts the wait and discards its late receipt", async () => {
  const { controls } = writer()
  let release!: () => void
  const pending = new Promise<void>((resolve) => {
    release = resolve
  })
  let starts = 0
  const reset = eviction({ id, coordinator: undefined, failure: fail, start: () => starts++, stop: () => undefined })
  reset.attach({
    ...controls,
    commit: () => withAcceptedReceipt(pending, controls.commit())
  })
  const waiting = Effect.runFork(reset.evict(unexpected))
  expect(waiting.pollUnsafe()).toBeUndefined()
  reset.close()
  release()
  expect(Exit.hasInterrupts(await Effect.runPromise(Fiber.await(waiting)))).toBe(true)
  expect(starts).toBe(1)
})
