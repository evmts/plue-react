/**
 * A reset spans restoration, writer election and the device's transaction receipt.
 *
 * @since 0.2.0
 */

import type { Persistence } from "@smthrs/effect-tanstack-db"
import { type SyncConfig, whenSyncAccepted } from "@tanstack/db"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"

type Params = Parameters<SyncConfig<object, string | number>["sync"]>[0]
type Controls = Pick<Params, "begin" | "truncate" | "commit" | "metadata">
const request = "smithers:electric:evict"
const writerReady = "smithers:electric:writer"

/**
 * Device metadata written in the same transaction as the reset.
 *
 * @private
 * @since 0.2.0
 */
export const resetToken = "smithers:electric:evicted"
let sequence = 0

interface Reset {
  readonly token: string
  readonly done: Deferred.Deferred<void>
  readonly peers: Set<string>
  writing: boolean
  unsubscribe?: () => void
}

/**
 * One pending reset per collection. A watcher can finish from the writer's reply or the matching device
 * transaction. A new writer checks the stored token before falling back to performing the reset itself.
 *
 * @private
 * @since 0.2.0
 */
export const eviction = (options: {
  readonly id: string
  readonly coordinator: Persistence.Coordinator | undefined
  readonly stop: () => void
  readonly start: () => void
  readonly failure: (cause: unknown) => Error
}) => {
  const { coordinator, id } = options
  let controls: Controls | undefined
  let installedToken: unknown
  let pending: Reset | undefined
  let closed = false
  const send = (type: string, token: string, ok?: boolean) =>
    coordinator?.publish(id, {
      v: 1,
      dbName: "",
      collectionId: id,
      senderId: coordinator.getNodeId(),
      ts: Date.now(),
      payload: { type, token, ok }
    })

  const finish = (reset: Reset, failure?: Error) => {
    if (pending !== reset) return
    pending = undefined
    reset.unsubscribe?.()
    try {
      for (const peer of reset.peers) send(resetToken, peer, failure === undefined)
      if (failure === undefined && controls !== undefined) options.start()
    } catch (cause) {
      failure = options.failure(cause)
    }
    Deferred.doneUnsafe(reset.done, failure === undefined ? Effect.void : Effect.die(failure))
  }

  const perform = (reset: Reset, sync: Controls) => {
    reset.unsubscribe?.()
    delete reset.unsubscribe
    if (reset.writing) return
    try {
      if (!sync.metadata) {
        if (coordinator === undefined) throw new Error("No coordinator for a watching collection")
        send(request, reset.token)
        return
      }
      // This metadata survives the next log cursor. A late promotion must not erase recovered rows.
      if (installedToken === reset.token) return finish(reset)
      reset.writing = true
      sync.begin()
      sync.truncate()
      sync.metadata.collection.set("electric:resume", { kind: "reset", updatedAt: Date.now() + 1 })
      if (coordinator !== undefined) sync.metadata.collection.set(resetToken, reset.token)
      const receipt = sync.commit()
      if (receipt === true) return finish(reset)
      void Promise.all([whenSyncAccepted(receipt), receipt]).then(
        () => finish(reset),
        (cause) => finish(reset, options.failure(cause))
      )
    } catch (cause) {
      finish(reset, options.failure(cause))
    }
  }

  const begin = (token: string, remote: boolean) => {
    const reset: Reset = { token, done: Deferred.makeUnsafe<void>(), peers: new Set(), writing: false }
    if (remote) reset.peers.add(token)
    pending = reset
    try {
      options.stop()
      if (controls !== undefined) perform(reset, controls)
    } catch (cause) {
      finish(reset, options.failure(cause))
    }
    return reset
  }

  const isPending = (reset: Reset) => pending === reset
  const off = coordinator?.subscribe(id, (message) => {
    const payload = message.payload as { type?: unknown; token?: unknown; ok?: unknown } | undefined
    if (payload?.type === request && controls?.metadata) {
      // Older watchers sent no token. They still need the device wiped.
      const token = typeof payload.token === "string" ? payload.token : `${message.senderId}:${message.ts}`
      if (pending !== undefined) pending.peers.add(token)
      else if (installedToken === token) send(resetToken, token, true)
      else begin(token, true)
    } else if (payload?.type === writerReady && pending && controls && !controls.metadata) {
      // A different tab took the lock while the original request had no writer to receive it.
      perform(pending, controls)
    } else if (payload?.type === resetToken && pending && !pending.writing && pending.token === payload.token) {
      finish(pending, payload.ok === true ? undefined : options.failure(new Error("Writer rejected reset")))
    }
  })

  return {
    attach(sync: Controls) {
      controls = sync
      // Read only at startup. Reading metadata in an open source transaction flushes its staged writes.
      if (sync.metadata && coordinator !== undefined) installedToken = sync.metadata.collection.get(resetToken)
      if (pending !== undefined) perform(pending, sync)
      else options.start()
      if (sync.metadata && coordinator !== undefined) send(writerReady, coordinator.getNodeId())
    },
    detach() {
      controls = undefined
      options.stop()
    },
    installed(token: unknown) {
      installedToken = token
      if (pending !== undefined && !pending.writing && token === pending.token) finish(pending)
    },
    evict(restore: (failed: () => void) => () => void) {
      return Effect.suspend(() => {
        if (closed) return Effect.interrupt
        if (pending !== undefined) return Deferred.await(pending.done)
        const reset = begin(`${coordinator?.getNodeId()}:${Date.now()}:${++sequence}`, false)
        if (controls === undefined && isPending(reset)) {
          const failed = () => finish(reset, options.failure(new Error("Collection restore failed")))
          try {
            const unsubscribe = restore(failed)
            if (isPending(reset) && controls === undefined) reset.unsubscribe = unsubscribe
            else unsubscribe()
          } catch (cause) {
            finish(reset, options.failure(cause))
          }
        }
        return Deferred.await(reset.done)
      })
    },
    close() {
      closed = true
      off?.()
      pending?.unsubscribe?.()
      if (pending !== undefined) Deferred.doneUnsafe(pending.done, Effect.interrupt)
      pending = undefined
    }
  }
}
