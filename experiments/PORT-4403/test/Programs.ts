/**
 * Random flows, random edits to them, and what an edit has to mean.
 *
 * A program is data, so the same one builds a real flow and predicts what
 * that flow does. The prediction knows nothing of plans, addresses or keys.
 */

import { Action, Flow, HumanTask } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import type { AnyFlow, Implementations } from "./Host.ts"

/** A literal, or the result of an earlier statement. */
export type Input = { readonly is: string } | { readonly from: string }

export type Statement =
  | {
    readonly kind: "read" | "write"
    readonly name: string
    readonly tag: "A" | "B"
    readonly input: Input
    readonly also?: Input
  }
  | { readonly kind: "gate"; readonly name: string }
  | { readonly kind: "both"; readonly name: string; readonly left: Statement; readonly right: Statement }
  | { readonly kind: "shout"; readonly name: string; readonly input: Input }

type Name = "read/A" | "read/B" | "write/A" | "write/B"

export interface Program {
  readonly steps: ReadonlyArray<Statement>
  /** The implementation version each action declares, if it does. */
  readonly versions: Readonly<Partial<Record<Name, string>>>
}

const calls: ReadonlyArray<Name> = ["read/A", "read/B", "write/A", "write/B"]

const declare = (name: Name, version: string | undefined): any =>
  Action.make(name, {
    payload: { x: Schema.String, y: Schema.String },
    success: Schema.String,
    ...(name.startsWith("write") ? { tier: "irreversible" as const } : {}),
    ...(version === undefined ? {} : { implementationVersion: version })
  })

/** What a call returns, short enough to nest and different for every input. */
const answer = (name: string, x: string, y: string): string => {
  let hash = 7
  for (const char of `${name}(${x},${y})`) hash = (hash * 31 + char.charCodeAt(0)) % 100_003
  return `${name.replace("/", "")}${hash}`
}

/** `write/A(x,y)` for every call that reached the outside world. */
export type World = Array<string>

export const implementations = (program: Program, world: World): Implementations => {
  const on = (name: Name) =>
    declare(name, program.versions[name]).toLayer(({ x, y }: { x: string; y: string }) =>
      Effect.sync(() => {
        world.push(`${name}(${x},${y})`)
        return answer(name, x, y)
      }), { implementationVersion: program.versions[name] })
  return Layer.mergeAll(on("read/A"), on("read/B"), on("write/A"), on("write/B")) as never
}

export const flowOf = (program: Program): AnyFlow => {
  const actions = Object.fromEntries(calls.map((name) => [name, declare(name, program.versions[name])]))
  const valueOf = (scope: Record<string, any>, input: Input | undefined) =>
    input === undefined ? "" : "is" in input ? input.is : scope[input.from] ?? "gone"
  const one = (statement: Statement, scope: Record<string, any>): any => {
    switch (statement.kind) {
      case "read":
      case "write":
        return actions[`${statement.kind}/${statement.tag}`].call({
          x: valueOf(scope, statement.input),
          y: valueOf(scope, statement.also)
        })
      case "gate":
        return HumanTask.action.call({ name: statement.name, kind: "confirm", prompt: "Go on?" })
      case "both":
        return Node.all({ left: one(statement.left, scope), right: one(statement.right, scope) })
      case "shout":
        return Node.succeed({ value: valueOf(scope, statement.input) }).pipe(
          Node.map(Node.capture({}, ({ value }: any) => value.toUpperCase()))
        )
    }
  }
  const from = (index: number, scope: Record<string, any>): any => {
    const statement = program.steps[index]
    if (statement === undefined) return Node.succeed(scope)
    // Only a sequence waits: a binding starts whatever does not read the gate.
    if (statement.kind === "gate") {
      return one(statement, scope).pipe(Node.andThen(from(index + 1, { ...scope, [statement.name]: "open" })))
    }
    // The captures are the rest of the program: this is what an edit changes.
    return one(statement, scope).pipe(
      Node.bindPlanned(
        Node.capture({ rest: JSON.stringify(program.steps.slice(index)) }, (value: any) =>
          from(index + 1, {
            ...scope,
            ...(statement.kind === "both"
              ? { [statement.left.name]: value.left, [statement.right.name]: value.right }
              : { [statement.name]: value })
          }))
      )
    )
  }
  return Flow.make("random/Program", {
    payload: { id: Schema.String },
    success: Schema.Record(Schema.String, Schema.String),
    body: Node.capture({ program: JSON.stringify(program) }, () => from(0, {})) as never
  }) as never
}

/** What a run of the program calls, up to a gate it stops at, and returns. */
export const predict = (program: Program, until?: string) => {
  const scope: Record<string, string> = {}
  const made: Array<string> = []
  const of = (input: Input | undefined) =>
    input === undefined ? "" : "is" in input ? input.is : scope[input.from] ?? "gone"
  const run = (statement: Statement): boolean => {
    switch (statement.kind) {
      case "read":
      case "write": {
        const name = `${statement.kind}/${statement.tag}`
        const [x, y] = [of(statement.input), of(statement.also)]
        made.push(`${name}(${x},${y})`)
        scope[statement.name] = answer(name, x, y)
        return true
      }
      case "gate":
        if (statement.name === until) return false
        scope[statement.name] = "open"
        return true
      case "shout":
        scope[statement.name] = of(statement.input).toUpperCase()
        return true
      case "both": {
        // Members start together, so neither waits for a gate in the other.
        const left = run(statement.left)
        return run(statement.right) && left
      }
    }
  }
  for (const statement of program.steps) if (!run(statement)) return { calls: made, value: undefined }
  return { calls: made, value: scope }
}

/** A small deterministic generator, so a failing case can be named by its seed. */
export const randomOf = (seed: number) => {
  let state = seed * 2_654_435_761 % 4_294_967_296
  const next = () => {
    state = (state + 0x6d2b79f5) % 4_294_967_296
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296
  }
  return {
    below: (count: number) => Math.floor(next() * count),
    chance: (odds: number) => next() < odds,
    pick: <A>(items: ReadonlyArray<A>): A => items[Math.floor(next() * items.length)]!
  }
}
export type Random = ReturnType<typeof randomOf>

const namesOf = (statement: Statement): ReadonlyArray<string> =>
  statement.kind === "both" ? [...namesOf(statement.left), ...namesOf(statement.right)] : [statement.name]

const inputOf = (random: Random, names: ReadonlyArray<string>): Input =>
  names.length > 0 && random.chance(0.6) ? { from: random.pick(names) } : { is: random.pick(["1", "2", "3"]) }

const call = (random: Random, names: ReadonlyArray<string>, name: string): Statement => ({
  kind: random.chance(0.5) ? "read" : "write",
  name,
  tag: random.pick(["A", "B"]),
  input: inputOf(random, names),
  ...(random.chance(0.3) ? { also: inputOf(random, names) } : {})
})

const statement = (random: Random, names: ReadonlyArray<string>, name: string): Statement =>
  random.chance(0.2)
    ? { kind: "both", name, left: call(random, names, `${name}l`), right: call(random, names, `${name}r`) }
    : random.chance(0.15)
    ? { kind: "shout", name, input: inputOf(random, names) }
    : call(random, names, name)

/** A few steps, a person, and a few more. */
export const programOf = (random: Random): Program => {
  const steps: Array<Statement> = []
  const names: Array<string> = []
  const add = (count: number, prefix: string) => {
    for (let index = 0; index < count; index++) {
      const next = statement(random, names, `${prefix}${index}`)
      steps.push(next)
      names.push(...namesOf(next))
    }
  }
  add(1 + random.below(4), "a")
  steps.push({ kind: "gate", name: "gate" })
  add(1 + random.below(3), "b")
  const versions: Partial<Record<Name, string>> = {}
  for (const name of calls) if (random.chance(0.5)) versions[name] = "1"
  return { steps, versions }
}

/** One to three of the changes people make: add, drop, change, swap or pair up steps, or ship a new implementation. */
export const editOf = (random: Random, program: Program, release: number): Program => {
  let next = [...program.steps]
  let versions = program.versions
  for (let edits = 1 + random.below(3); edits > 0; edits--) {
    const at = random.below(next.length)
    const names = next.slice(0, at).flatMap(namesOf).filter((name) => name !== "gate")
    const target = next[at]!
    switch (random.below(6)) {
      case 0:
        next = [...next.slice(0, at), statement(random, names, `n${release}${edits}`), ...next.slice(at)]
        break
      case 1:
        if (target.kind !== "gate" && next.length > 2) next = next.filter((_, index) => index !== at)
        break
      case 2:
        if (target.kind === "read" || target.kind === "write") next[at] = { ...target, input: inputOf(random, names) }
        break
      case 3:
        if (target.kind !== "gate" && at + 1 < next.length && next[at + 1]!.kind !== "gate") {
          next = [...next.slice(0, at), next[at + 1]!, target, ...next.slice(at + 2)]
        }
        break
      case 4:
        if (target.kind === "read" || target.kind === "write") {
          next[at] = {
            kind: "both",
            name: `p${release}${edits}`,
            left: target,
            right: call(random, names, `p${release}${edits}r`)
          }
        }
        break
      case 5:
        versions = { ...versions, [random.pick(calls)]: String(release) }
    }
  }
  return { steps: next, versions }
}

export const countsOf = (calls: ReadonlyArray<string>): Map<string, number> => {
  const counts = new Map<string, number>()
  for (const made of calls) counts.set(made, (counts.get(made) ?? 0) + 1)
  return counts
}

/** The writes of `calls` that `others` does not account for, one for one. */
export const unexplained = (calls: ReadonlyArray<string>, others: ReadonlyArray<string>): ReadonlyArray<string> => {
  const left = countsOf(others)
  return calls.filter((made) => {
    if (!made.startsWith("write/")) return false
    const count = left.get(made) ?? 0
    left.set(made, count - 1)
    return count <= 0
  })
}
