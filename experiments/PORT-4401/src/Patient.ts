/**
 * The best the current design can do, for comparison: the same held request,
 * asked again for as long as it takes. It is the fix to make if nothing else
 * changes, and every number the courier is judged by is measured against it.
 */
import type { Hosts } from "@smthrs/engine"
import { Effect, Schedule } from "effect"
import { RpcClientError } from "effect/rpc/RpcClientError"
import type { Connect } from "./Caller.ts"

/** Forever: 250 ms, doubling, at most 5 s apart. A proxy's error page counts as a lost connection. */
const patience = Schedule.min([Schedule.exponential("250 millis"), Schedule.spaced("5 seconds")])

export const binding = (connect: Connect): Hosts.Binding => ({
  _tag: "Proxy",
  connect: (group) =>
    Effect.map(connect(group), (client) =>
      Object.fromEntries(
        Object.entries(client as Record<string, (request: object) => Effect.Effect<unknown, unknown>>).map(
          ([operation, ask]) => [
            operation,
            (request: object) =>
              Effect.retry(ask(request), { while: (error) => error instanceof RpcClientError, schedule: patience })
          ]
        )
      ))
})
