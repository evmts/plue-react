import { Effect, Layer, ManagedRuntime, Result } from "effect"
import { expect } from "vitest"
import * as Author from "../src/Author.ts"
import * as Authorize from "../src/Authorize.ts"
import * as Catalog from "../src/Catalog.ts"
import * as Chain from "../src/Chain.ts"
import type * as Event from "../src/Event.ts"
import * as Journal from "../src/Journal.ts"
import * as QuickJsRunner from "../src/QuickJsRunner.ts"

const subject = "subject"

/** Catalog calls each scripted link makes, and how many of them the crashed link had settled. */
export const calls = 24
export const settled = 16

/** The fold budget of one resume. Today it takes about 7 passes. A fold per call would add `calls`. */
export const maxPasses = 16

const matchesPerCall = 12
const line = (link: number, page: number, match: number) => link * 1_000 + page * 10 + match

/** The script for one link. Its outcome depends on every result it was served, replayed or live. */
const script = (link: number, links: number): string =>
  [
    "```flow",
    `let total = 0`,
    `for (let page = 0; page < ${calls}; page++) {`,
    `  const found = await ctx.call("search", { link: ${link}, page, query: "TODO" })`,
    `  for (const match of found.matches) total += match.line`,
    `}`,
    link === links
      ? `return done({ link: ${link}, total })`
      : `return to(await ctx.call("author", { context: ["link ${link + 1}"] }))`,
    "```"
  ].join("\n")

/** The terminal of a chain of `links` scripted links, computed without the chain. */
export const terminal = (links: number) => {
  let total = 0
  for (let page = 0; page < calls; page++) {
    for (let match = 0; match < matchesPerCall; match++) total += line(links, page, match)
  }
  return Result.succeed({ _tag: "Done", value: { link: links, total } })
}

/** Every catalog call of `links` whole links, in order, as `link/page`. */
export const everyCall = (links: number): ReadonlyArray<string> =>
  Array.from({ length: links * calls }, (_, index) => `${Math.floor(index / calls) + 1}/${index % calls}`)

/**
 * Opens a chain under the production QuickJS runner, over its own copy of
 * `history`, and counts what a run costs. The author and the catalog entry are
 * functions. The append at position `lost` fails, as on a journal that is gone.
 */
export const open = async (history: ReadonlyArray<Event.Event>, links: number, lost?: number) => {
  const cost = { appends: 0, authored: 0, executed: [] as Array<string>, read: 0, reads: 0 }
  const journal = Layer.effect(
    Journal.Journal,
    Effect.map(Journal.Journal, (memory) =>
      Journal.make({
        append: (event, position) =>
          position === lost
            ? Effect.fail(new Journal.JournalError({ message: "the journal is gone" }))
            : Effect.tap(memory.append(event, position), () =>
              Effect.sync(() => {
                cost.appends++
              })),
        read: Effect.tap(memory.read, (events) =>
          Effect.sync(() => {
            cost.reads++
            cost.read += events.length
          }))
      }))
  ).pipe(Layer.provide(Journal.layerMemory(history)))
  const search: Catalog.Entry = {
    description: "Search the workspace",
    handler: (payload) =>
      Effect.sync(() => {
        const { link, page } = payload as { readonly link: number; readonly page: number }
        cost.executed.push(`${link}/${page}`)
        return {
          matches: Array.from({ length: matchesPerCall }, (_, match) => ({
            line: line(link, page, match),
            path: `packages/pkg-${page}/src/file-${match}.ts`,
            text: "// TODO tidy this module"
          }))
        }
      }),
    name: "search"
  }
  const runtime = ManagedRuntime.make(Layer.mergeAll(
    journal,
    Authorize.layerAllowAll,
    Author.layerFn(({ context }) => {
      cost.authored++
      return script(Number(/^link (\d+)$/.exec(context.at(-1)!)?.[1] ?? 1), links)
    }),
    Catalog.layer(Catalog.withSystem([search])),
    QuickJsRunner.layer()
  ))
  // Builds the layers now, so timing `run` times the run and nothing else.
  await runtime.runPromise(Effect.void)
  return {
    /** Disposes the chain and returns its journal with what the run cost. */
    close: async () => {
      const spent = { ...cost }
      const events = await runtime.runPromise(Effect.flatMap(Journal.Journal, (service) => service.read))
      await runtime.dispose()
      return { ...spent, events }
    },
    run: () => runtime.runPromise(Effect.result(Chain.run({ chain: subject, goal: "audit the workspace" })))
  }
}

/** Opens, runs and closes one chain. */
export const once = async (history: ReadonlyArray<Event.Event>, links: number, lost?: number) => {
  const chain = await open(history, links, lost)
  const result = await chain.run()
  return { ...await chain.close(), result }
}

/**
 * Runs a chain of `links` scripted links behind `finishedRuns` others, whole
 * and then crashed: the journal refuses the receipt of a call in the last link
 * whose handler already succeeded.
 */
export const crash = async (links: number, finishedRuns: number) => {
  // The finished runs are one real run under other names. The subject's own run
  // behind them proves the copy: it must equal the relabelled original.
  const original = (await once([], links)).events
  const relabel = (chain: string) => original.map((event) => ({ ...event, chain }))
  const finished = Array.from({ length: finishedRuns }, (_, index) => relabel(`finished-${index}`)).flat()
  const whole = await once(finished, links)
  expect(whole.result).toEqual(terminal(links))
  expect(whole.events).toEqual([...finished, ...relabel(subject)])
  expect(whole.executed).toEqual(everyCall(links))

  const lost = whole.events.length - 1 - (calls - settled)
  const crashed = await once(finished, links, lost)
  expect(Result.isFailure(crashed.result) && crashed.result.failure).toMatchObject({ code: "journal_unavailable" })
  expect(crashed.events).toEqual(whole.events.slice(0, lost))
  expect(crashed.executed.at(-1)).toBe(`${links}/${settled}`)
  return { crashed: crashed.events, finished, whole: whole.events }
}

/** How often one resume inspects an event, over the events the journal holds. */
export const foldPasses = async (history: ReadonlyArray<Event.Event>, links: number): Promise<number> => {
  let inspected = 0
  const observed = history.map((event) =>
    Object.defineProperty({ ...event }, "_tag", {
      enumerable: true,
      get: () => {
        inspected++
        return event._tag
      }
    })
  )
  expect((await once(observed, links)).result).toEqual(terminal(links))
  return inspected / history.length
}
