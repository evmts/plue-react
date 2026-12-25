/**
 * The original, `@smthrs/chain` as it is on disk, behind the same `Job` as
 * the candidate. Nothing of it is changed or copied: this file only supplies
 * the services its public API asks a host for, on the same file journal and
 * the same interpreter build the candidate uses.
 */
import { Effect, Layer } from "effect"
import * as Author from "chain:Author"
import * as Authorize from "chain:Authorize"
import * as Catalog from "chain:Catalog"
import * as Chain from "chain:Chain"
import type * as ChainEvent from "chain:Event"
import * as ChainJournal from "chain:Journal"
import * as QuickJsRunner from "chain:QuickJsRunner"
import * as SubChains from "chain:SubChains"
import type { Result, Tool } from "./engine.ts"
import { file, type Journal } from "./journal.ts"

export interface Job {
  readonly goal: string
  readonly tools: ReadonlyArray<Tool>
  readonly author: (context: ReadonlyArray<string>) => Promise<string>
  /** The journal file. Running the same job on the same file resumes it. */
  readonly path: string
  /** Start over what is recorded under a changed goal or changed tools. */
  readonly revise?: boolean
}

export type Slot = Catalog.CallSlot

/** What the improved stack adds, all of it through the original's public seams. */
export interface Extra {
  readonly author: (context: ReadonlyArray<string>) => ReadonlyArray<string>
  readonly entries: (host: ReadonlyArray<Catalog.Entry>) => ReadonlyArray<Catalog.Entry>
  readonly top: (service: Catalog.Service) => Catalog.Service
}

const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error)

/** The scope a new root chain starts under, as the original's docs advise when a goal or a tool has changed. */
const scopeOf = (events: ReadonlyArray<ChainEvent.Event>): number =>
  Math.max(1, ...events.map((event) => Number(/^run(\d+)/.exec(event.chain ?? "")?.[1] ?? 1)))

export const drive = async (
  job: Job,
  decorate: (journal: Journal<ChainEvent.Event>) => Extra | undefined = () => undefined
): Promise<Result> => {
  const log = file<ChainEvent.Event>(job.path)
  const extra = decorate(log)
  try {
    const entries: ReadonlyArray<Catalog.Entry> = job.tools.map(({ capabilities, description, name, run }) => ({
      name,
      description,
      capabilities,
      handler: (payload, slot) =>
        Effect.tryPromise({
          // The id is built from the slot, as `docs` tell a handler to do.
          try: () =>
            run(payload, {
              id: `${slot?.chain}/${slot?.link}/${slot?.ordinal}`,
              scope: slot?.chain ?? "",
              spawn: () => Promise.reject(new Error("sub-agents are the original's own entry"))
            }),
          catch: (error) => new Catalog.CallError({ name, message: messageOf(error) })
        })
    }))
    const journal = ChainJournal.make({
      append: (event, expected) =>
        Effect.suspend(() =>
          log.events.length === expected
            ? Effect.asVoid(Effect.promise(() => log.append(event)))
            : Effect.fail(
              new ChainJournal.JournalError({ code: "journal_conflict", message: `expected position ${expected}` })
            )
        ),
      read: Effect.sync(() => [...log.events])
    })
    const author = Author.make({
      author: ({ context }) => Effect.promise(() => job.author(extra === undefined ? context : extra.author(context)))
    })
    const base = Layer.mergeAll(
      Layer.succeed(ChainJournal.Journal)(journal),
      Layer.succeed(Author.Author)(author),
      QuickJsRunner.layer()
    )
    const catalog = Layer.effect(Catalog.Catalog)(
      Effect.map(
        SubChains.make({ entries: extra?.entries(entries) ?? entries, maxCallsPerLink: 2048 }),
        (service) => extra?.top(service) ?? service
      )
    ).pipe(Layer.provide(base))
    const attempt = (scope: number) =>
      Effect.runPromise(
        Effect.result(Chain.run({ goal: job.goal, chain: `run${scope}`, maxCallsPerLink: 2048 })).pipe(
          Effect.provide(Layer.mergeAll(base, catalog, Authorize.layerAllowAll))
        )
      )
    let scope = scopeOf(log.events)
    if (job.revise === true) scope++
    let result = await attempt(scope)
    if (result._tag === "Failure" && "code" in result.failure && result.failure.code === "replay_divergence") {
      result = await attempt(scope + 1)
    }
    if (result._tag === "Failure") throw result.failure
    return JSON.parse(JSON.stringify(result.success))
  } finally {
    log.close()
  }
}

export const run = (job: Job): Promise<Result> => drive(job)
