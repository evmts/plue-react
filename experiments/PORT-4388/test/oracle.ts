/**
 * The list a program describes, worked out from scratch for every read: no
 * state, no increments, no shared code with `src/engine.ts` or `src/format.ts`.
 */
import type { Controls, Line } from "../src/engine.ts"
import type { Clause, Program, Row, Scalar } from "../src/program.ts"

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "variant" })

const holds = (row: Row, clauses: ReadonlyArray<Clause> = []): boolean =>
  clauses.every((clause) => {
    const value = (row[clause.field] ?? null) as Scalar
    return "in" in clause ? clause.in.includes(value) : !clause.not.includes(value)
  })

const wordOf = (program: Program, field: string, value: unknown): string | undefined =>
  value === null || value === undefined ? undefined : (program.words?.[field]?.[String(value)]?.word ?? String(value))

const compareBy =
  (program: Program, sort: Controls["sort"] | NonNullable<Program["sort"]>[number]) =>
  (left: Row, right: Row): number => {
    const { by } = sort!
    if ("first" in sort! && sort.first !== undefined) {
      const place = (row: Row): number => {
        const at = sort.first!.indexOf((row[by] ?? null) as Scalar)
        return at === -1 ? sort.first!.length : at
      }
      return place(left) - place(right)
    }
    const isTime = program.times?.includes(by) === true
    const valueOf = (row: Row) => (isTime && row[by] != null ? Date.parse(String(row[by])) : row[by])
    const a = valueOf(left)
    const b = valueOf(right)
    if (a == null || b == null) return a == null ? (b == null ? 0 : 1) : -1
    const order = typeof a === "string" ? collator.compare(a, b as string) : Number(a) - Number(b)
    return sort!.dir === "desc" ? -order : order
  }

/** Everything an engine answers. */
export interface Expected {
  readonly lines: ReadonlyArray<Line>
  readonly total: number
  readonly visible: number
  readonly counts: ReadonlyArray<number>
  readonly tallies: Readonly<Record<string, ReadonlyMap<Scalar, number>>>
}

export const expected = (
  program: Program,
  rows: ReadonlyArray<Row>,
  controls: Controls,
  closed: ReadonlySet<string>
): Expected => {
  // A repeated key keeps its last row.
  const unique = [...new Map(rows.map((row) => [row[program.key] as string, row])).values()]
  const admitted = unique.filter((row) => holds(row, program.where))
  const sorts = [...(controls.sort === undefined ? [] : [controls.sort]), ...(program.sort ?? [])].map((sort) =>
    compareBy(program, sort)
  )
  const sorted = admitted.sort((left, right) => {
    for (const compare of sorts) {
      const order = compare(left, right)
      if (order !== 0) return order
    }
    return (left[program.key] as string) < (right[program.key] as string) ? -1 : 1
  })
  const words = controls.search
    .normalize("NFC")
    .toLowerCase()
    .split(/\s+/)
    .filter((word) => word !== "")
  const visible = sorted.filter((row) => {
    const text = (program.search ?? [])
      .map((field) => wordOf(program, field, row[field]) ?? "")
      .join("\n")
      .normalize("NFC")
      .toLowerCase()
    return (
      words.every((word) => text.includes(word)) &&
      Object.entries(controls.filters).every(([field, value]) => (row[field] ?? null) === value)
    )
  })
  const lineOf = (row: Row): Line => ({ kind: "row", key: row[program.key] as string, row })
  const field = controls.group
  let lines: Array<Line> = visible.map(lineOf)
  if (field !== undefined) {
    const groups = Map.groupBy(visible, (row) => (row[field] ?? null) as Scalar)
    const known = Object.keys(program.words?.[field] ?? {})
    const place = (value: Scalar): number =>
      value === null ? 2 : known.length === 0 ? 0 : known.includes(String(value)) ? 0 : 1
    lines = [...groups]
      .map(([value, members]) => ({ value, members, label: wordOf(program, field, value) ?? "None" }))
      .sort(
        (a, b) =>
          place(a.value) - place(b.value) ||
          known.indexOf(String(a.value)) - known.indexOf(String(b.value)) ||
          collator.compare(a.label, b.label)
      )
      .flatMap(({ label, members, value }) => {
        const key = JSON.stringify(value)
        const open = !closed.has(key)
        return [
          { kind: "group", key, label, size: members.length, open } as const,
          ...(open ? members.map(lineOf) : [])
        ]
      })
  }
  return {
    lines,
    total: admitted.length,
    visible: visible.length,
    counts: (program.counts ?? []).map(({ sum, where }) =>
      admitted
        .filter((row) => holds(row, where))
        .reduce((total, row) => total + (sum === undefined ? 1 : ((row[sum] as number | null) ?? 0)), 0)
    ),
    tallies: Object.fromEntries(
      (program.filters ?? []).map(({ field: name }) => {
        const groups = Map.groupBy(admitted, (row) => (row[name] ?? null) as Scalar)
        return [name, new Map([...groups].map(([value, members]) => [value, members.length]))]
      })
    )
  }
}
