import { Agent } from "@smthrs/agent"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as ManagedRuntime from "effect/ManagedRuntime"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import type { RunEvent } from "../contract.ts"
import { run } from "./loop.ts"
import { Start } from "./protocol.ts"

/** A run needs none of these, so they are gone before it starts. */
const network = ["fetch", "XMLHttpRequest", "WebSocket", "WebTransport", "EventSource", "Worker", "importScripts"]

const disconnect = Effect.sync(() => {
  for (const name of network) Object.defineProperty(self, name, { value: undefined })
})

const sandbox = ManagedRuntime.make(Layer.tap(Agent.layerDefaults, () => disconnect))

const decode = Schema.decodeUnknownSync(Start)

const post = (event: RunEvent) => Effect.sync(() => self.postMessage(event))

// Loads the sandbox at once, so a worker made ahead of its run is ready for it.
// What fails here or below reaches the page as this worker's `error` event.
sandbox.context().catch(reportError)

// One worker, one run: the page starts it with one message and ends it when the run ends.
self.addEventListener("message", ({ data }) => {
  sandbox.runPromise(Stream.runForEach(run(decode(data)), post)).catch(reportError)
}, { once: true })
