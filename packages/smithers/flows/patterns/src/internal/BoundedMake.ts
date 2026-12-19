/**
 * The declaration side of `Bounded`: its types and `all`, which throws a
 * `PatternError` for a declaration it cannot build. `Bounded.vibe`
 * re-exports all of it beside `run`, the pattern's Effect form.
 *
 * @since 0.1.0
 */

import * as Node from "@smthrs/plan/Node"
import type * as Planned from "@smthrs/plan/Planned"
import type * as Types from "effect/Types"
import type { PatternError } from "../PatternError.ts"
import * as Compose from "./Compose.ts"

/**
 * Configuration for {@link all}.
 *
 * `priority` is the container's default: a member that carries its own
 * `Node.priority` keeps it, and every other member inherits this one.
 *
 * @category models
 * @since 0.1.0
 */
export interface AllOptions {
  readonly concurrency: number
  readonly priority?: number | undefined
}

/**
 * Configuration for {@link run}.
 *
 * `priorities` holds per-member priorities by name; `priority` is the default
 * for every member that names none.
 *
 * @category models
 * @since 0.1.0
 */
export interface RuntimeOptions {
  readonly concurrency: number
  readonly priority?: number | undefined
  readonly priorities?: Readonly<Record<string, number>> | undefined
}

interface Ranked<Member> {
  readonly name: string
  readonly member: Member
  readonly rank: number
  readonly index: number
}

// Every refusal is minted once, as a value. `all` throws it, because a
// declaration is built eagerly and a broken one is a programming error. `run`
// FAILS with it, because `PatternError` is in its declared error channel and a
// caller composing it must be able to claim the refusal with `Effect.catchTag`.
// A thrown refusal inside `Effect.suspend` would be a defect no handler claims.
/**
 * Shared with `run` in the public module.
 *
 * @since 0.1.0
 * @private
 */
export const widthRefusal = (concurrency: number): PatternError | undefined =>
  Compose.concurrencyRefusal("Bounded", concurrency)

/**
 * Shared with `run` in the public module.
 *
 * @since 0.1.0
 * @private
 */
export const nonEmptyRefusal = (names: ReadonlyArray<string>): PatternError | undefined =>
  Compose.nonEmptyMembersRefusal("Bounded", names)

const width = (concurrency: number): void => {
  const refusal = widthRefusal(concurrency)
  if (refusal !== undefined) throw refusal
}

const nonEmpty = (names: ReadonlyArray<string>): void => {
  const refusal = nonEmptyRefusal(names)
  if (refusal !== undefined) throw refusal
}

const declaredPriority = (node: Node.Any): number | undefined => Node.declaredPriority(node.ast)

// Descending priority, declaration order among equals, so a plan built twice
// from the same record is identical.
/**
 * Shared with `run` in the public module.
 *
 * @since 0.1.0
 * @private
 */
export const ranked = <Member>(
  members: Readonly<Record<string, Member>>,
  rank: (name: string, member: Member) => number
): ReadonlyArray<Ranked<Member>> =>
  Object.entries(members)
    .map(([name, member], index) => ({ name, member, rank: rank(name, member), index }))
    .sort((left, right) => right.rank - left.rank || left.index - right.index)

// Own entries only, so a prototype-shaped member name stays a data property.
const joined = (records: ReadonlyArray<Readonly<Record<string, unknown>>>): Readonly<Record<string, unknown>> =>
  Object.fromEntries(records.flatMap((record) => Object.entries(record)))

/**
 * Joins a record of members with a static width bound.
 *
 * Members are split into batches of `concurrency` in priority order and the
 * batches are sequenced, so the plan shows exactly how many calls can be in
 * flight. The result is one record carrying every member's value under its
 * declared name.
 *
 * @category constructors
 * @since 0.1.0
 */
export const all = <const Nodes extends Readonly<Record<string, Node.Any>>>(
  members: Nodes,
  options: AllOptions
): Node.Node<
  Types.Simplify<{ readonly [K in keyof Nodes]: Node.Success<Nodes[K]> }>,
  Node.Error<Nodes[keyof Nodes]>,
  Node.Services<Nodes[keyof Nodes]>
> => {
  width(options.concurrency)
  const names = Object.keys(members)
  nonEmpty(names)
  const priorities = new Map<string, number>()
  for (const name of names) {
    const value = declaredPriority(members[name]!) ?? options.priority ?? 0
    const refusal = Compose.safeIntegerPriorityRefusal("Bounded", name, value)
    if (refusal !== undefined) throw refusal
    priorities.set(name, value)
  }
  const order = ranked(members, (name) => priorities.get(name)!)
  const batches: Array<Record<string, Node.Any>> = []
  for (let offset = 0; offset < order.length; offset += options.concurrency) {
    batches.push(
      Object.fromEntries(
        order.slice(offset, offset + options.concurrency).map((entry) => [
          entry.name,
          options.priority === undefined || declaredPriority(entry.member) !== undefined
            ? entry.member
            : Node.priority(entry.member, options.priority)
        ])
      ) as Record<string, Node.Any>
    )
  }
  // Each batch gates the next one, so the plan carries the width bound as
  // dependency edges rather than as a note a scheduler has to honour. A planned
  // result may be passed on, never computed on, and reading a member off it by
  // name is not always a reference: a planned value answers `then` with
  // `undefined` and refuses `toString`, `valueOf` and `toJSON`. So each batch's
  // record is carried whole and the joined record is merged from the real
  // values at run time, which holds every member name `Node.all` holds.
  const visit = (
    batch: number,
    carried: ReadonlyArray<Planned.Planned<Readonly<Record<string, unknown>>>>
  ): Node.Node<Readonly<Record<string, unknown>>, unknown, any> => {
    const members = batches[batch]
    if (members === undefined) {
      return Node.map(
        // Planned references resolve to the real values at run time.
        Node.succeed(carried as ReadonlyArray<Readonly<Record<string, unknown>>>),
        Node.capture({ joined: order.map((entry) => entry.name) }, joined)
      )
    }
    return Node.bindPlanned(
      Node.all(members),
      Node.capture({ batch, members: Object.keys(members) }, (reference) =>
        Node.andThen(
          Node.succeed(reference),
          visit(batch + 1, [...carried, reference])
        ))
    )
  }
  // Batching preserves each member and key; only the private accumulator
  // erases their heterogeneous types while it assembles planned references.
  return visit(0, []) as Node.Node<
    Types.Simplify<{ readonly [K in keyof Nodes]: Node.Success<Nodes[K]> }>,
    Node.Error<Nodes[keyof Nodes]>,
    Node.Services<Nodes[keyof Nodes]>
  >
}
