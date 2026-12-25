/**
 * Width as topology: the best this experiment found on the current stack.
 *
 * Both forms take the nodes `Bounded.all` takes and settle with the record it
 * settles with. Neither needs anything but public `Node` constructors, so the
 * interpreter, the journal and the plan stay as they are.
 */
import { Node } from "@smthrs/plan"

type Members = Readonly<Record<string, Node.Any>>
type Reference = unknown

const collect = (names: ReadonlyArray<string>, refs: ReadonlyArray<Reference>) =>
  Node.map(
    Node.succeed(refs),
    Node.capture({ names }, (values: ReadonlyArray<unknown>) =>
      Object.fromEntries(names.map((name, index) => [name, values[index]])))
  )

/**
 * `concurrency` chains side by side, members dealt out in turn. A chain never
 * waits for its neighbours, so this is never slower than batches: batches wait
 * for the slowest member of every row, lanes only for the slowest chain.
 */
export const lanes = (members: Members, concurrency: number): Node.Any => {
  const names = Object.keys(members)
  const width = Math.min(concurrency, names.length)
  const lane = (first: number): Node.Any => {
    const visit = (index: number, refs: ReadonlyArray<Reference>): Node.Any =>
      index >= names.length
        ? Node.succeed(refs)
        : Node.bindPlanned(
          members[names[index]!]!,
          Node.capture({ lane: first, width, name: names[index] }, (ref: unknown) =>
            Node.andThen(Node.succeed(ref), visit(index + width, [...refs, ref])))
        )
    return visit(first, [])
  }
  const table = Node.all(Object.fromEntries(Array.from({ length: width }, (_, index) => [`lane${index}`, lane(index)])))
  return Node.map(
    table,
    Node.capture({ names, width }, (rows: Readonly<Record<string, unknown>>) =>
      Object.fromEntries(names.map((name, index) => {
        const row = rows[`lane${index % width}`] as ReadonlyArray<unknown>
        return [name, row[Math.floor(index / width)]]
      })))
  )
}

/**
 * Member `i` starts once `i - concurrency + 1` of the members before it have
 * settled. That is a true work-conserving bound drawn as edges. Each gate
 * names every earlier member, so the plan grows with the square of the count.
 */
export const rolling = (members: Members, concurrency: number): Node.Any => {
  const names = Object.keys(members)
  const visit = (index: number, refs: ReadonlyArray<Reference>): Node.Any => {
    if (index === names.length) return collect(names, refs)
    const member = members[names[index]!]!
    const gated = index < concurrency ? member : Node.andThen(
      Node.quorum(
        index - concurrency + 1,
        Object.fromEntries(refs.map((ref, earlier) => [names[earlier]!, Node.succeed(ref)]))
      ),
      member
    )
    return Node.bindPlanned(
      gated,
      Node.capture({ concurrency, name: names[index] }, (ref: unknown) => visit(index + 1, [...refs, ref]))
    )
  }
  return visit(0, [])
}
