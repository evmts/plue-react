/** A page with nothing on it but the adapter, for the browser test to drive from outside. */
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import { type Connection, connect } from "../../../src/bridge/LocalRunner.ts"
import type { RunEvent } from "../../../src/contract.ts"

const scope = Scope.makeUnsafe()
let connection: Connection | undefined
let running: Fiber.Fiber<void> | undefined

const page = {
  events: new Array<RunEvent>(),
  lost: false,
  /** The agent's name, or the code the page could not connect with. */
  connect: (port: number, code: string) =>
    Effect.runPromise(connect({ port, code }).pipe(
      Scope.provide(scope),
      Effect.map((made) => {
        connection = made
        Effect.runFork(Effect.andThen(made.lost, Effect.sync(() => page.lost = true)))
        return made.agent.name
      }),
      Effect.catch((error) => Effect.succeed(error.code))
    )),
  run: (id: string, prompt: string) => {
    if (connection === undefined) throw new Error("not connected")
    running = Effect.runFork(connection.runner.run({ id, prompt }).pipe(
      Stream.runForEach((event) => Effect.sync(() => page.events.push(event)))
    ))
    return Effect.runPromise(Effect.asVoid(Fiber.await(running)))
  },
  stop: () => running === undefined ? Promise.resolve() : Effect.runPromise(Fiber.interrupt(running)),
  disconnect: () => Effect.runPromise(Scope.close(scope, Exit.void))
}

declare global {
  interface Window {
    page: typeof page
  }
}
window.page = page
