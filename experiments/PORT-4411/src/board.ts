/**
 * A board whose cards each move through the columns on their own.
 *
 * Same options, same call payloads and same settled record as `Kanban.make`
 * for one pass without `onComplete`. What differs is the shape: `Kanban.make`
 * waits for a whole column before the next one starts, and this waits for
 * nothing but the card's own previous column.
 */
import { Flow } from "@smthrs/flow"
import type { Kanban } from "@smthrs/patterns"
import { Node } from "@smthrs/plan"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { type Limits, within } from "./capacity.ts"

type Members = Readonly<Record<string, Node.Any>>

interface Column {
  readonly name: string
  readonly flow: { readonly call: (payload: any) => Node.Any; readonly errorSchema?: Schema.Top }
}

export interface Options {
  readonly name: string
  readonly columns: ReadonlyArray<Column>
  readonly items: ReadonlyArray<Kanban.Item>
}

/** What one card settles with. `rejected` is set when a column turned it away. */
interface Trip {
  readonly outputs: ReadonlyArray<unknown>
  readonly rejected: { readonly error: unknown } | null
}

const trip = (columns: ReadonlyArray<Column>, item: Kanban.Item) => {
  const visit = (index: number, outputs: ReadonlyArray<unknown>): Node.Any => {
    const column = columns[index]
    if (column === undefined) return Node.succeed({ outputs, rejected: null })
    return Node.catch(
      Node.bindPlanned(
        column.flow.call({ column: column.name, item, previous: outputs.at(-1) }),
        Node.capture({ item: item.id, column: column.name }, (output: unknown) => visit(index + 1, [...outputs, output]))
      ),
      { onFailure: (error: unknown) => Node.succeed({ outputs, rejected: { error } }) as Node.Any }
    )
  }
  return visit(0, [])
}

const settle = (columns: ReadonlyArray<Column>, ids: ReadonlyArray<string>) => {
  // A rejection leaves the run as data, so it is encoded as its member declares it.
  const wire = (column: Column, error: unknown) =>
    column.flow.errorSchema === undefined ? error : Option.getOrElse(
      Schema.encodeUnknownOption(Schema.toCodecJson(column.flow.errorSchema as Schema.Codec<unknown>))(error),
      () => error
    )
  return (trips: Readonly<Record<string, Trip>>): Kanban.Board<unknown, unknown> => {
    const board = ids.filter((id) => trips[id]!.outputs.length > 0).map((id) =>
      [id, Object.fromEntries(trips[id]!.outputs.map((output, index) => [columns[index]!.name, output]))] as const
    )
    const failed = columns.flatMap((column, index) =>
      ids.filter((id) => trips[id]!.rejected !== null && trips[id]!.outputs.length === index)
        .map((id) => ({ id, column: column.name, error: wire(column, trips[id]!.rejected!.error) }))
    )
    return {
      board: Object.fromEntries(board),
      completed: ids.filter((id) => trips[id]!.rejected === null),
      failed,
      iterations: 1
    }
  }
}

/** Declares the board, with the way it is bounded left to `bounded`. */
export const board = (options: Options, bounded: (members: Members) => Node.Any): Flow.Flow<any, any, any, any, any> => {
  const ids = options.items.map((item) => item.id)
  const names = options.columns.map((column) => column.name)
  return Flow.make(options.name, {
    payload: { input: Schema.Unknown },
    success: Schema.Unknown,
    error: Schema.Unknown,
    body: Node.capture({ ids, names }, () =>
      Node.map(
        bounded(Object.fromEntries(options.items.map((item) => [item.id, trip(options.columns, item)]))) as Node.Node<any>,
        Node.capture({ ids, names }, settle(options.columns, ids))
      ))
  } as any) as any
}

/**
 * Larger than any number of admission passes a run can make, so the ageing in
 * `Scheduling` never puts a new card ahead of one already on its way.
 */
const cardStride = 1_000_000

/** Earlier members first: a card that has started finishes before another begins. */
export const finishFirst = (limits: Limits) => (members: Members): Node.Any =>
  within(
    limits,
    Node.all(Object.fromEntries(
      Object.entries(members).map(([name, member], index, all) =>
        [name, Node.priority(member, (all.length - index) * cardStride)]
      )
    ))
  )
