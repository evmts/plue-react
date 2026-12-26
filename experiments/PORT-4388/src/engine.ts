/**
 * Keeps a live list's order, groups, counts and search up to date as its query
 * changes. It takes the whole-array snapshots `Host.Live` serves, finds what
 * changed by reference, and moves only those rows.
 */
import { instantOf, test, wordOf } from "./format.ts"
import { type Compare, Ordered } from "./ordered.ts"
import type { Program, Row, RowSchema, Scalar } from "./program.ts"

/** What the person has set. */
export interface Controls {
  readonly search: string
  /** The chosen value by filter field; a field not listed admits every value. */
  readonly filters: Readonly<Record<string, Scalar>>
  readonly group: string | undefined
  readonly sort: { readonly by: string; readonly dir: "asc" | "desc" } | undefined
}

/** One line of the list. */
export type Line =
  | { readonly kind: "row"; readonly key: string; readonly row: Row }
  | {
      readonly kind: "group"
      readonly key: string
      readonly label: string
      readonly size: number
      readonly open: boolean
    }

interface Term {
  /** Records the row's sort value for a slot. */
  readonly write: (slot: number, row: Row) => void
  readonly same: (slot: number, row: Row) => boolean
  readonly compare: Compare
  readonly grow: (capacity: number) => void
  /** Each slot's place, a whole number from 0 below `distinct`: places compare as `compare` does. */
  readonly rank: (slots: Int32Array) => Ranks
}

interface Group {
  readonly value: Scalar
  readonly label: string
  readonly rank: number
  readonly all: Ordered
  readonly shown: Ordered
}

const based = 1
const shown = 2

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "variant" })

const scalar = (value: unknown): Scalar =>
  typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? value : null

/** Text as search compares it. */
const fold = (text: string): string => text.normalize("NFC").toLowerCase()

const numberTerm = (valueOf: (row: Row) => number, dir: 1 | -1): Term => {
  let column = new Float64Array(0)
  return {
    rank: (slots) => {
      const places = new Float64Array(slots.length)
      let least = Infinity
      let most = -Infinity
      let whole = true
      for (let index = 0; index < slots.length; index++) {
        const value = dir * column[slots[index]!]!
        places[index] = value
        if (value !== value) continue
        if (value < least) least = value
        if (value > most) most = value
        whole &&= Number.isInteger(value)
      }
      // Integers are their own places once shifted to start at 0. Missing values come after them.
      const direct = whole && most - least < Number.MAX_SAFE_INTEGER / 2
      const last = most === -Infinity ? 0 : direct ? most - least + 1 : Infinity
      for (let index = 0; index < places.length; index++) {
        const value = places[index]!
        places[index] = value !== value ? last : direct ? value - least : value
      }
      return direct || most === -Infinity ? { places, distinct: last + 1 } : ranksOf(places)
    },
    write: (slot, row) => {
      column[slot] = valueOf(row)
    },
    same: (slot, row) => Object.is(column[slot], valueOf(row)),
    // NaN is a missing value: last, whichever way the rest runs.
    compare: (left, right) => {
      const a = column[left]!
      const b = column[right]!
      return a === b ? 0 : a !== a ? (b !== b ? 0 : 1) : b !== b ? -1 : a < b ? -dir : dir
    },
    grow: (capacity) => {
      const next = new Float64Array(capacity)
      next.set(column.subarray(0, capacity))
      column = next
    }
  }
}

const textTerm = (field: string, dir: 1 | -1): Term => {
  const column: Array<string | undefined> = []
  const valueOf = (row: Row): string | undefined => {
    const value = row[field]
    return typeof value === "string" ? value : undefined
  }
  return {
    rank: (slots) => {
      const values = new Set<string>()
      for (const slot of slots) if (column[slot] !== undefined) values.add(column[slot]!)
      const sorted = [...values].sort((a, b) => dir * collator.compare(a, b))
      const places = new Map<string | undefined, number>()
      let place = -1
      for (const [index, value] of sorted.entries()) {
        // Two spellings the collator calls equal share a place.
        if (index === 0 || collator.compare(sorted[index - 1]!, value) !== 0) place += 1
        places.set(value, place)
      }
      places.set(undefined, place + 1)
      return { places: Float64Array.from(slots, (slot) => places.get(column[slot])!), distinct: place + 2 }
    },
    write: (slot, row) => {
      column[slot] = valueOf(row)
    },
    same: (slot, row) => column[slot] === valueOf(row),
    compare: (left, right) => {
      const a = column[left]
      const b = column[right]
      return a === b ? 0 : a === undefined ? 1 : b === undefined ? -1 : dir * collator.compare(a, b)
    },
    grow: () => undefined
  }
}

/** Sort values as whole numbers a native sort can use, all below `distinct`. */
interface Ranks {
  readonly places: Float64Array
  readonly distinct: number
}

const ranksOf = (values: Float64Array): Ranks => {
  const distinct = values.slice().sort()
  let count = 0
  for (const value of distinct) if (count === 0 || distinct[count - 1] !== value) distinct[count++] = value
  const places = new Float64Array(values.length)
  for (let index = 0; index < values.length; index++) {
    const value = values[index]!
    let low = 0
    let high = count - 1
    while (low < high) {
      const middle = (low + high) >> 1
      if (distinct[middle]! < value) low = middle + 1
      else high = middle
    }
    places[index] = low
  }
  return { places, distinct: count }
}

/**
 * Sorts slots by every term, then by `compare` where the terms tie. Each row's
 * places are packed with its index into one exact double, so the sort is the
 * engine's native one and calls nothing back per comparison.
 */
const sortSlots = (slots: Int32Array, terms: ReadonlyArray<Term>, compare: Compare): Int32Array => {
  const count = slots.length
  if (count < 2) return slots
  let code: Ranks = { places: new Float64Array(count), distinct: 1 }
  for (const term of terms) {
    let next = term.rank(slots)
    if (code.distinct * next.distinct >= Number.MAX_SAFE_INTEGER) {
      code = ranksOf(code.places)
      next = ranksOf(next.places)
    }
    const places = code.places
    for (let index = 0; index < count; index++) places[index] = places[index]! * next.distinct + next.places[index]!
    code = { places, distinct: code.distinct * next.distinct }
    // Packed with an index it must stay below 2^53, where doubles stop being exact.
    if (code.distinct * count >= Number.MAX_SAFE_INTEGER) code = ranksOf(places)
  }
  const packed = new Float64Array(count)
  for (let index = 0; index < count; index++) packed[index] = code.places[index]! * count + index
  packed.sort()
  const sorted = new Int32Array(count)
  let from = 0
  for (let index = 0; index < count; index++) {
    const value = packed[index]!
    sorted[index] = slots[value % count]!
    if (index > 0 && Math.floor(value / count) !== Math.floor(packed[index - 1]! / count)) {
      if (index - from > 1) sorted.subarray(from, index).sort(compare)
      from = index
    }
  }
  if (count - from > 1) sorted.subarray(from).sort(compare)
  return sorted
}

export class Engine {
  readonly program: Program
  controls: Controls
  private readonly schema: RowSchema
  private readonly where: (row: Row) => boolean
  private readonly counters: ReadonlyArray<{ readonly holds: (row: Row) => boolean; readonly sum: string | undefined }>
  private snapshot: ReadonlyArray<Row> = []
  private rows: Array<Row | undefined> = []
  private keys: Array<string> = []
  private slots = new Map<string, number>()
  private free: Array<number> = []
  private capacity = 0
  private flags = new Uint8Array(0)
  private groupOf: Array<Group | undefined> = []
  private groups = new Map<Scalar, Group>()
  private listed: Array<Group> = []
  private terms: ReadonlyArray<Term> = []
  private values: Array<number> = []
  private tallies = new Map<string, Map<Scalar, number>>()
  private hay: Array<string> | undefined
  private words: ReadonlyArray<string> = []
  private chosen: ReadonlyArray<readonly [string, Scalar]> = []
  private readonly closed = new Set<Scalar>()

  constructor(program: Program, schema: RowSchema) {
    this.program = program
    this.schema = schema
    this.where = test(program.where)
    this.counters = (program.counts ?? []).map((count) => ({ holds: test(count.where), sum: count.sum }))
    this.controls = { search: "", filters: {}, group: program.grouped, sort: undefined }
    this.terms = this.termsOf()
    this.reset()
  }

  /** Rows the program's own conditions admit. */
  get total(): number {
    let total = 0
    for (const group of this.listed) total += group.all.size
    return total
  }

  /** Rows left after the person's search and filters. */
  get visible(): number {
    let total = 0
    for (const group of this.listed) total += group.shown.size
    return total
  }

  /** Lines on the list: its visible rows, and a heading for each group that has any. */
  get length(): number {
    let lines = 0
    for (const group of this.listed) lines += this.linesOf(group)
    return lines
  }

  /** The program's counts, over every row its own conditions admit. */
  counts(): ReadonlyArray<number> {
    return this.values
  }

  /** How many rows hold each value of a filter's field, over the same rows. */
  tally(field: string): ReadonlyMap<Scalar, number> {
    return this.tallies.get(field) ?? new Map()
  }

  /** The lines from `from` up to `to`. */
  read(from: number, to: number): ReadonlyArray<Line> {
    const lines: Array<Line> = []
    let before = 0
    for (const group of this.listed) {
      const size = this.linesOf(group)
      const heading = size > 0 && this.controls.group !== undefined ? 1 : 0
      for (let line = Math.max(from, before); line < Math.min(to, before + size); line++) {
        if (line - before < heading) lines.push(this.headingOf(group))
        else {
          const slot = group.shown.at(line - before - heading)
          lines.push({ kind: "row", key: this.keys[slot]!, row: this.rows[slot]! })
        }
      }
      before += size
      if (before >= to) break
    }
    return lines
  }

  /** The line a row or a group's heading is on; -1 when it shows on none. */
  lineOf(kind: Line["kind"], key: string): number {
    const slot = kind === "row" ? this.slots.get(key) : undefined
    const holder = slot === undefined ? undefined : this.groupOf[slot]
    let before = 0
    for (const group of this.listed) {
      const size = this.linesOf(group)
      if (kind === "group") {
        if (size > 0 && keyOf(group.value) === key) return before
      } else if (group === holder) {
        const heading = this.controls.group === undefined ? 0 : 1
        if (size <= heading || (this.flags[slot!]! & shown) === 0) return -1
        return before + heading + group.shown.indexOf(slot!, this.compare)
      }
      before += size
    }
    return -1
  }

  /** Opens or closes a group by its heading's key. */
  toggle(key: string): void {
    for (const { value } of this.listed) {
      if (keyOf(value) !== key) continue
      if (!this.closed.delete(value)) this.closed.add(value)
      return
    }
  }

  /** Takes the query's current rows, and answers how many it had to touch. */
  set(rows: ReadonlyArray<Row>): number {
    const previous = this.snapshot
    if (rows === previous) return 0
    this.snapshot = rows
    // Fewer slots than rows means the last snapshot repeated a key, so what changed can't be told by key.
    if (this.slots.size !== previous.length) return this.rebuild(rows)
    const changed: Array<Row> = []
    const gone: Array<Row> = []
    compareSnapshots(previous, rows, this.program.key, changed, gone)
    if (changed.length + gone.length > Math.max(512, rows.length / 8)) return this.rebuild(rows)
    const kept = new Set(changed.map((row) => row[this.program.key]))
    for (const row of gone) if (!kept.has(row[this.program.key])) this.drop(row[this.program.key] as string)
    for (const row of changed) this.put(row)
    return this.slots.size === rows.length ? changed.length + gone.length : this.rebuild(rows)
  }

  /** Changes what the person has set. */
  control(next: Partial<Controls>): void {
    const before = this.controls
    this.controls = { ...before, ...next }
    if (this.controls.group !== before.group || this.controls.sort !== before.sort) {
      if (this.controls.group !== before.group) this.closed.clear()
      this.terms = this.termsOf()
      for (const term of this.terms) {
        term.grow(this.capacity)
        for (let slot = 0; slot < this.rows.length; slot++) {
          const row = this.rows[slot]
          if (row !== undefined) term.write(slot, row)
        }
      }
      this.arrange()
      return
    }
    const search = fold(this.controls.search).trim()
    const words = search === "" ? [] : search.split(/\s+/)
    // Typing on narrows what already shows: every row that will match is among those that match now.
    const narrows = this.controls.filters === before.filters && search.startsWith(fold(before.search).trim())
    this.words = words
    this.chosen = Object.entries(this.controls.filters)
    this.sift(narrows)
  }

  private readonly compare: Compare = (left, right) => {
    for (const term of this.terms) {
      const order = term.compare(left, right)
      if (order !== 0) return order
    }
    const a = this.keys[left]!
    const b = this.keys[right]!
    return a < b ? -1 : a > b ? 1 : 0
  }

  private linesOf(group: Group): number {
    const size = group.shown.size
    if (this.controls.group === undefined) return size
    return size === 0 ? 0 : this.closed.has(group.value) ? 1 : size + 1
  }

  private headingOf(group: Group): Line {
    return {
      kind: "group",
      key: keyOf(group.value),
      label: group.label,
      size: group.shown.size,
      open: !this.closed.has(group.value)
    }
  }

  private termsOf(): ReadonlyArray<Term> {
    const {
      controls: { sort },
      program
    } = this
    const times = new Set(program.times)
    const sorts = [...(sort === undefined ? [] : [sort]), ...(program.sort ?? [])]
    return sorts.map((entry) => {
      const { by } = entry
      const dir = entry.dir === "desc" ? -1 : 1
      const first = "first" in entry ? entry.first : undefined
      if (first !== undefined) {
        const ranks = new Map(first.map((value, index) => [value, index]))
        return numberTerm((row) => ranks.get(scalar(row[by])) ?? first.length, 1)
      }
      if (times.has(by)) return numberTerm((row) => instantOf(row[by]) ?? NaN, dir)
      const type = this.schema.properties?.[by]?.type
      if (type === "string" || (Array.isArray(type) && type.includes("string"))) return textTerm(by, dir)
      return numberTerm((row) => {
        const value = row[by]
        return typeof value === "number" ? value : typeof value === "boolean" ? Number(value) : NaN
      }, dir)
    })
  }

  private reset(): void {
    this.values = this.counters.map(() => 0)
    this.tallies = new Map((this.program.filters ?? []).map(({ field }) => [field, new Map()]))
  }

  private reserve(count: number): void {
    if (count <= this.capacity) return
    this.capacity = Math.max(64, count, this.capacity * 2)
    const flags = new Uint8Array(this.capacity)
    flags.set(this.flags)
    this.flags = flags
    for (const term of this.terms) term.grow(this.capacity)
  }

  private rebuild(rows: ReadonlyArray<Row>): number {
    this.rows = []
    this.keys = []
    this.slots = new Map()
    this.free = []
    this.hay = undefined
    this.reset()
    this.reserve(rows.length)
    for (const row of rows) {
      const key = row[this.program.key]
      if (typeof key !== "string") continue
      let slot = this.slots.get(key)
      if (slot === undefined) {
        slot = this.rows.length
        this.slots.set(key, slot)
        this.keys.push(key)
      }
      this.rows[slot] = row
    }
    for (let slot = 0; slot < this.rows.length; slot++) {
      const row = this.rows[slot]!
      const admitted = this.where(row)
      this.flags[slot] = admitted ? based : 0
      if (admitted) this.count(row, 1)
      for (const term of this.terms) term.write(slot, row)
    }
    this.arrange()
    return rows.length
  }

  /** Sorts and groups every admitted row again. */
  private arrange(): void {
    this.groups = new Map()
    this.listed = []
    this.groupOf = []
    const order = new Int32Array(this.rows.length)
    let count = 0
    for (let slot = 0; slot < this.rows.length; slot++) {
      if (this.rows[slot] !== undefined && (this.flags[slot]! & based) !== 0) order[count++] = slot
    }
    const sorted = sortSlots(order.slice(0, count), this.terms, this.compare)
    const members = new Map<Group, Array<number>>()
    for (const slot of sorted) {
      const group = this.groupFor(this.rows[slot]!)
      this.groupOf[slot] = group
      const slots = members.get(group)
      if (slots === undefined) members.set(group, [slot])
      else slots.push(slot)
    }
    for (const [group, slots] of members) group.all.fill(Int32Array.from(slots))
    this.sift(false)
  }

  /** Works out which rows show, keeping their order. */
  private sift(narrows: boolean): void {
    if (this.words.length > 0 && this.hay === undefined) {
      this.hay = this.rows.map((row) => (row === undefined ? "" : this.hayOf(row)))
    }
    const into = new Int32Array(this.rows.length)
    const keep = (slot: number): boolean => {
      const passes = this.passes(slot)
      this.flags[slot] = passes ? based | shown : based
      return passes
    }
    for (const group of this.listed) {
      group.shown.fill(into, (narrows ? group.shown : group.all).select(keep, into))
    }
  }

  private passes(slot: number): boolean {
    const row = this.rows[slot]!
    for (const [field, value] of this.chosen) if (scalar(row[field]) !== value) return false
    for (const word of this.words) if (!this.hay![slot]!.includes(word)) return false
    return true
  }

  private hayOf(row: Row): string {
    let text = ""
    for (const field of this.program.search ?? []) {
      const word = wordOf(this.program, field, row[field])
      if (word !== undefined) text += `${word}\n`
    }
    return fold(text)
  }

  private groupFor(row: Row): Group {
    const field = this.controls.group
    const value = field === undefined ? null : scalar(row[field])
    const known = this.groups.get(value)
    if (known !== undefined) return known
    const words = field === undefined ? undefined : this.program.words?.[field]
    const rank = words === undefined ? 0 : Object.keys(words).indexOf(String(value))
    const group: Group = {
      value,
      label: field === undefined ? "" : (wordOf(this.program, field, value) ?? "None"),
      rank: value === null ? Infinity : rank === -1 ? 1e9 : rank,
      all: new Ordered(),
      shown: new Ordered()
    }
    this.groups.set(value, group)
    let at = 0
    while (at < this.listed.length && byGroup(this.listed[at]!, group) < 0) at += 1
    this.listed.splice(at, 0, group)
    return group
  }

  private put(row: Row): void {
    const key = row[this.program.key] as string
    let slot = this.slots.get(key)
    if (slot === undefined) {
      slot = this.free.pop() ?? this.rows.length
      this.reserve(slot + 1)
      this.slots.set(key, slot)
      this.keys[slot] = key
      this.enter(slot, row)
      return
    }
    const before = this.rows[slot]!
    const admitted = this.where(row)
    const group = this.controls.group
    const moves =
      admitted !== ((this.flags[slot]! & based) !== 0) ||
      (group !== undefined && scalar(before[group]) !== scalar(row[group])) ||
      this.terms.some((term) => !term.same(slot, row))
    if (moves) {
      this.leave(slot)
      this.enter(slot, row)
      return
    }
    this.rows[slot] = row
    if (this.hay !== undefined) this.hay[slot] = this.hayOf(row)
    if (!admitted) return
    this.count(before, -1)
    this.count(row, 1)
    const passes = this.passes(slot)
    const holder = this.groupOf[slot]!.shown
    if (passes === ((this.flags[slot]! & shown) !== 0)) return
    if (passes) holder.insert(slot, this.compare)
    else holder.remove(slot, this.compare)
    this.flags[slot] = passes ? based | shown : based
  }

  private drop(key: string): void {
    const slot = this.slots.get(key)
    if (slot === undefined) return
    this.leave(slot)
    this.slots.delete(key)
    this.rows[slot] = undefined
    this.free.push(slot)
  }

  private enter(slot: number, row: Row): void {
    this.rows[slot] = row
    for (const term of this.terms) term.write(slot, row)
    if (this.hay !== undefined) this.hay[slot] = this.hayOf(row)
    if (!this.where(row)) {
      this.flags[slot] = 0
      return
    }
    this.count(row, 1)
    const group = this.groupFor(row)
    this.groupOf[slot] = group
    group.all.insert(slot, this.compare)
    const passes = this.passes(slot)
    if (passes) group.shown.insert(slot, this.compare)
    this.flags[slot] = passes ? based | shown : based
  }

  private leave(slot: number): void {
    const flags = this.flags[slot]!
    if ((flags & based) === 0) return
    const group = this.groupOf[slot]!
    group.all.remove(slot, this.compare)
    if ((flags & shown) !== 0) group.shown.remove(slot, this.compare)
    this.count(this.rows[slot]!, -1)
    this.groupOf[slot] = undefined
    this.flags[slot] = 0
    if (group.all.size === 0) {
      this.groups.delete(group.value)
      this.listed.splice(this.listed.indexOf(group), 1)
    }
  }

  private count(row: Row, by: 1 | -1): void {
    for (let index = 0; index < this.counters.length; index++) {
      const { holds, sum } = this.counters[index]!
      if (!holds(row)) continue
      const value = sum === undefined ? 1 : row[sum]
      if (typeof value === "number" && Number.isSafeInteger(value)) this.values[index]! += by * value
    }
    for (const [field, tally] of this.tallies) {
      const value = scalar(row[field])
      const next = (tally.get(value) ?? 0) + by
      if (next === 0) tally.delete(value)
      else tally.set(value, next)
    }
  }
}

/** A group value as a key no other value shares: `"1"` and `1` differ. */
const keyOf = (value: Scalar): string => JSON.stringify(value)

const byGroup = (left: Group, right: Group): number =>
  left.rank - right.rank ||
  collator.compare(left.label, right.label) ||
  (keyOf(left.value) < keyOf(right.value) ? -1 : 1)

/** How far to look for a row that moved past an insert or a removal before asking by key. */
const lookahead = 16

/**
 * What changed between two snapshots whose unchanged rows keep their object.
 * Both are walked together; only a stretch that does not line up is matched by
 * key. A row that moved can be reported in both lists.
 */
const compareSnapshots = (
  previous: ReadonlyArray<Row>,
  next: ReadonlyArray<Row>,
  key: string,
  changed: Array<Row>,
  gone: Array<Row>
): void => {
  let left = 0
  let right = 0
  let previousEnd = previous.length
  let nextEnd = next.length
  while (previousEnd > 0 && nextEnd > 0 && previous[previousEnd - 1] === next[nextEnd - 1]) {
    previousEnd -= 1
    nextEnd -= 1
  }
  while (left < previousEnd && right < nextEnd) {
    const before = previous[left]!
    const after = next[right]!
    if (before === after) {
      left += 1
      right += 1
      continue
    }
    if (before[key] === after[key]) {
      changed.push(after)
      left += 1
      right += 1
      continue
    }
    let ahead = 1
    while (ahead <= lookahead) {
      if (right + ahead < nextEnd && next[right + ahead] === before) {
        for (let index = 0; index < ahead; index++) changed.push(next[right++]!)
        break
      }
      if (left + ahead < previousEnd && previous[left + ahead] === after) {
        for (let index = 0; index < ahead; index++) gone.push(previous[left++]!)
        break
      }
      ahead += 1
    }
    if (ahead <= lookahead) continue
    const known = new Map<unknown, Row>()
    for (let index = left; index < previousEnd; index++) known.set(previous[index]![key], previous[index]!)
    for (let index = right; index < nextEnd; index++) {
      const row = next[index]!
      if (known.get(row[key]) !== row) changed.push(row)
      known.delete(row[key])
    }
    for (const row of known.values()) gone.push(row)
    return
  }
  while (left < previousEnd) gone.push(previous[left++]!)
  while (right < nextEnd) changed.push(next[right++]!)
}
