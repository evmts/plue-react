/**
 * Durable steps that notice their own code changing.
 *
 * `trace.action` declares an ordinary `@smthrs/flows` action. The step's
 * `idempotencyKey` carries a code token: the one an earlier run recorded, while
 * every function and declaration that run used still reads the same, and a new
 * one otherwise. The engine, its store and its keys are unchanged.
 */
import { Action } from "@smthrs/flows"
import * as Effect from "effect/Effect"
import type * as Schema from "effect/Schema"
import { appendFileSync, mkdirSync, readFileSync } from "node:fs"
import { randomUUID } from "node:crypto"
import { dirname } from "node:path"
import { getCallSites } from "node:util"
import { pathToFileURL } from "node:url"
import { runtime, type Trace } from "./Runtime.ts"
import { sha } from "./Syntax.ts"

export type Policy = "traced" | "program"

interface Entry {
  readonly step: string
  readonly input: string
  readonly token: string
  readonly trace: Trace
}

const isEntry = (value: unknown): value is Entry => {
  if (typeof value !== "object" || value === null) return false
  const entry = value as Partial<Entry>
  return typeof entry.step === "string" && typeof entry.input === "string" && typeof entry.token === "string" &&
    typeof entry.trace === "object" && entry.trace !== null && ["exact", "program", "never"].includes(entry.trace.kind) &&
    (entry.trace.kind !== "exact" || typeof entry.trace.facts === "object" && entry.trace.facts !== null && Object.keys(entry.trace.facts).length > 0)
}

/** A line cut short by a crash, or edited by hand, fails its checksum and is a trace nobody has. */
const read = (file: string): Array<Entry> => {
  let text: string
  try { text = readFileSync(file, "utf8") } catch { return [] }
  return text.split("\n").flatMap((line) => {
    const at = line.indexOf(" ")
    if (at === -1 || line.slice(0, at) !== sha(line.slice(at + 1))) return []
    const entry: unknown = JSON.parse(line.slice(at + 1))
    return isEntry(entry) ? [entry] : []
  })
}

const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, item: unknown) =>
    typeof item === "object" && item !== null && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : 1))
      : item)

export interface Options {
  /** Where traces are kept. Losing the file costs reruns, never a wrong result. */
  readonly file: string
  /** `program` keys every step by the whole program: the best a whole-file digest can do. */
  readonly policy?: Policy | undefined
}

export const make = (options: Options) => {
  if (runtime.program.modules.size === 0) {
    // Without the loader every program would look the same, and every old result would be reused.
    throw new Error("code-trace: start the program with `node --import <code-trace>/register.ts`")
  }
  const entries = read(options.file)
  const tokens = new Map<string, { readonly token: string; readonly why: string }>()
  const explained = new Map<string, string>()

  const tokenFor = (step: string, input: string): string => {
    const key = `${step}\n${input}`
    const chosen = tokens.get(key)
    if (chosen !== undefined) return chosen.token
    const choose = (): { token: string; why: string } => {
      const closure = runtime.program.closure()
      if (options.policy === "program") return { token: closure, why: "whole program" }
      const mine = entries.filter((entry) => entry.step === step && entry.input === input)
      if (mine.at(-1)?.trace.kind === "never") return { token: randomUUID(), why: (mine.at(-1)!.trace as { why: string }).why }
      const byToken = new Map<string, Array<Trace>>()
      for (const entry of mine) byToken.set(entry.token, [...byToken.get(entry.token) ?? [], entry.trace])
      let why = mine.length === 0 ? "first run" : "the program changed"
      for (const [token, traces] of [...byToken].reverse()) {
        // One token can have several traces when a step ran twice. All must hold.
        let stale = false
        for (const trace of traces) {
          if (trace.kind !== "exact") {
            if (token !== closure) { stale = true; why = trace.why }
            continue
          }
          const changed = runtime.holds(trace.facts)
          if (changed !== undefined) { stale = true; why = `changed ${changed}` }
        }
        if (!stale) return { token, why: "same code" }
      }
      return { token: closure, why }
    }
    const next = choose()
    tokens.set(key, next)
    explained.set(step, next.why)
    return next.token
  }

  return {
    /** Why each step's code did or did not match an earlier run. */
    explained: explained as ReadonlyMap<string, string>,
    /** The token alone, for a host that drives steps itself. */
    tokenFor,
    observe: <A>(step: string, input: string, site: { url: string; line: number }, work: () => A): A => {
      const token = tokenFor(step, input)
      const window = runtime.open()
      try {
        const result = work()
        runtime.close(window)
        record(step, input, token, runtime.explain(window, runtime.program.at(site.url, site.line), []))
        return result
      } finally {
        runtime.close(window)
      }
    },
    action: <
      const Tag extends string,
      Payload extends Schema.Struct.Fields,
      Success extends Schema.Top,
      Failure extends Schema.Top = Schema.Never
    >(
      tag: Tag,
      declared: {
        readonly payload: Payload
        readonly success: Success
        readonly error?: Failure
        readonly fileBoundary: Parameters<typeof Action.make<Tag, Payload, Success, Failure>>[1]["fileBoundary"]
      },
      handler: (payload: Schema.Struct<Payload>["Type"]) => Effect.Effect<Success["Type"], Failure["Type"]>
    ) => {
      const caller = getCallSites(2)[1]!
      const url = caller.scriptName.startsWith("file:") ? caller.scriptName : pathToFileURL(caller.scriptName).href
      const version = { implementationVersion: `code-trace/${options.policy ?? "traced"}` } as const
      const action = Action.make(tag, {
        ...declared,
        idempotencyKey: (input) => {
          const text = canonical(input)
          return JSON.stringify([text, tokenFor(tag, text)])
        },
        ...version
      })
      const layer = action.toLayer((payload: Schema.Struct<Payload>["Type"]) =>
        Effect.context<never>().pipe(Effect.flatMap((context) => {
          const text = canonical(payload)
          const token = tokenFor(tag, text)
          const services = [...context.mapUnsafe.keys() as Iterable<string | symbol>].map((key) => typeof key === "symbol" ? key.description ?? "" : key).filter((key) => !/^(~?effect\/|~?@smthrs\/|~?@effect\/)/.test(key))
          const window = runtime.open()
          return Effect.suspend(() => handler(payload)).pipe(
            Effect.tap(() => Effect.sync(() => {
              runtime.close(window)
              // Written before the engine records the result, so a crash leaves a trace without a
              // result (the step runs again), never a result without its trace.
              record(tag, text, token, runtime.explain(window, runtime.program.at(url, caller.lineNumber), services))
            })),
            Effect.onExit(() => Effect.sync(() => runtime.close(window)))
          )
        })), version)
      return { action, layer }
    }
  }

  function record(step: string, input: string, token: string, trace: Trace): void {
    if (options.policy === "program") return
    if (trace.kind !== "exact") explained.set(step, `${explained.get(step)}; ${trace.kind === "program" ? "keyed by the whole program" : "will always run"}: ${trace.why}`)
    const line = JSON.stringify({ step, input, token, trace } satisfies Entry)
    mkdirSync(dirname(options.file), { recursive: true })
    // One append per trace, so two processes writing at once keep whole lines.
    appendFileSync(options.file, `\n${sha(line)} ${line}\n`)
  }
}
