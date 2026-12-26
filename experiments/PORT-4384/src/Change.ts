/** The whole path in one place: rehearse, ask once, settle. */
import * as Connectors from "@smthrs/integrations/Connectors"
import { Effect, Layer } from "effect"
import { type Approve, connect, outside, type Place, transport } from "./Accounts.ts"
import { type ChangeSet, digest, matches } from "./ChangeSet.ts"
import type { Waits } from "./Once.ts"
import { type Connection, type Options, type Read, rehearse as rehearseWith } from "./Rehearsal.ts"
import { services } from "./Services.ts"
import { boot } from "./Engine.ts"
import { Outer, recheck, registration, type Report, settle, undo } from "./Settle.ts"

export interface Host {
  readonly place: Place
  readonly connections: ReadonlyArray<Connection>
  readonly waits: Waits
}

const reading = (connected: Layer.Layer<Connectors.Connections>): Read => ({ connection, request, service }) =>
  Effect.flatMap(Connectors.Host, (host) => host.exchange(service, request, connection)).pipe(
    Effect.provide(transport(connected))
  ) as ReturnType<Read>

const nobody: Approve = () => Effect.succeed(false)

export const rehearse = (host: Host, job: string, program: string, options: Pick<Options, "ifItFails" | "looks"> = {}) => {
  // A rehearsal holds no approval, so the package's transport would refuse a write even if one got this far.
  const connected = connect(host.place, host.connections, nobody)
  return rehearseWith({
    program,
    job,
    connections: host.connections,
    connect: connected,
    outside: outside(host.place),
    read: reading(connected),
    ...options
  })
}

/**
 * The package asks its host about every single write. The answer here is yes only for a request that is in the
 * approved change set, letter for letter, with a real value wherever the person was shown a stand-in.
 */
export const inApproved = (set: ChangeSet, door: string): Approve => (service, request) =>
  Effect.succeed(set.effects.some((effect) =>
    effect.service === service && matches(services.get(service)!.tag(effect.request, effect.key, door), request, set.stands)
  ))

export const settling = (host: Host, set: ChangeSet, directory: string, approved: ReadonlySet<string>) => {
  const said = (value: string) => approved.has(value)
  const connected = connect(
    host.place,
    host.connections,
    said(digest(set)) ? inApproved(set, host.place.reports) : nobody
  )
  const runtime = boot(
    directory,
    registration.pipe(
      Layer.provideMerge(transport(connected)),
      Layer.provideMerge(Layer.succeed(Outer, {
        outside: outside(host.place),
        read: reading(connected),
        waits: host.waits,
        connect: connected,
        approved: said
      }))
    )
  )
  return {
    run: () => runtime.runPromise(settle(set) as never) as Promise<Report>,
    undo: (report: Report) => runtime.runPromise(undo(set, report) as never) as Promise<Report>,
    recheck: (report: Report) => recheck(set, report, outside(host.place)),
    stop: () => runtime.dispose()
  }
}
