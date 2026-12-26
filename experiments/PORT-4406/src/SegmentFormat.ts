/**
 * A segment: a few thousand journal rows, from one run or many, held as columns.
 *
 * Every byte of every row comes back. What the live table repeats is stored once or not at all: the event id is
 * derived from the producer identity, the run id is cut out of payloads that mention it, and a digest or a long text
 * is stored once per segment, whichever columns mention it.
 */

import { JournalEvent } from "../../../packages/smithers/flows/journal/src/index.ts"
import { ByteReader, ByteWriter, deflate, inflate } from "./ByteStream.ts"
import * as JsonShape from "./JsonShape.ts"

/** One row of `flows_journal_events`, exactly as stored. */
export interface Row {
  readonly runId: string
  readonly seq: number
  readonly eventId: string
  readonly sourceId: string
  readonly sourceSeq: number
  readonly emittedAtMs: number
  readonly eventType: string
  readonly payloadJson: string
  readonly metaJson: string
}

/** What a reader needs to decide whether the body is worth inflating. */
export interface Index {
  readonly count: number
  readonly runIds: ReadonlyArray<string>
  /** Row to its position in `runIds`. */
  readonly runs: Uint32Array
  readonly seqs: Float64Array
  readonly times: Float64Array
  readonly typeNames: ReadonlyArray<string>
  readonly types: Uint32Array
}

export interface Segment {
  readonly index: Index
  readonly row: (position: number) => Row
}

const magic = 0x534a5031 // "SJP1"

/** Marks the row's own run id inside a value; the marks below stand for a token stored elsewhere. */
const ownRun = "\u0001"
const tokenKinds = [
  { mark: "\u0002", digits: 64 },
  { mark: "\u0003", digits: 40 },
  { mark: "\u0004", digits: 32 },
  { mark: "\u0005", digits: 36 }
] as const
const proseMark = "\u0006"
const proseKind = tokenKinds.length
const tokenPattern = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{32,}/g
const markPattern = /[\u0002-\u0005]/g
/** A shorter run id would match inside unrelated text and hide the digests this format looks for. */
const minimumRunId = 6
/** Values at least this long are prose: kept in row order, where a reply, its code and its echo sit close together. */
const minimumProse = 48
const integerPattern = /^(?:0|[1-9][0-9]{0,14})$/

const columnKind = { text: 0, constant: 1, integer: 2 } as const

const hexToBytes = (hex: string): Uint8Array => {
  const digits = hex.replaceAll("-", "")
  const bytes = new Uint8Array(digits.length / 2)
  for (let at = 0; at < bytes.length; at++) bytes[at] = Number.parseInt(digits.slice(at * 2, at * 2 + 2), 16)
  return bytes
}

const hexPairs = Array.from({ length: 256 }, (_, byte) => byte.toString(16).padStart(2, "0"))
const bytesToHex = (bytes: Uint8Array, uuid: boolean): string => {
  let hex = ""
  for (const byte of bytes) hex += hexPairs[byte]!
  return uuid
    ? `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
    : hex
}

/** Values in row order, and the tokens their marks stand for, in the order the marks appear. */
class Column {
  readonly values: Array<string> = []
  readonly references: Array<number> = []
  private readonly last = [-1, -1, -1, -1, -1]

  /** References are deltas: columns that walk the same digests in the same order become runs of ones. */
  refer(kind: number, id: number): void {
    this.references.push(id - this.last[kind]!)
    this.last[kind] = id
  }

  write(text: ByteWriter, binary: ByteWriter): void {
    const { values } = this
    if (values.every((value) => integerPattern.test(value))) {
      binary.varint(columnKind.integer)
      let previous = 0
      for (const value of values) {
        const next = Number(value)
        binary.signed(next - previous)
        previous = next
      }
      return
    }
    const constant = values.every((value) => value === values[0])
    binary.varint(constant ? columnKind.constant : columnKind.text)
    text.text(constant ? values[0]! : values.join("\n"))
    for (const reference of this.references) binary.signed(reference)
  }
}

/** Distinct digests, UUIDs and long texts of a segment, each stored once however many columns mention it. */
class Tokens {
  private readonly ids = tokenKinds.map(() => new Map<string, number>())
  private readonly proseIds = new Map<string, number>()
  readonly prose = new Column()

  /** Puts `value` in `column`, replacing what is stored elsewhere by marks. */
  add(column: Column, value: string, run: string): void {
    const local = run.length >= minimumRunId ? value.replaceAll(run, ownRun) : value
    const found: Array<readonly [kind: number, id: number]> = []
    const abstract = local.replace(tokenPattern, (match) => {
      const kind = tokenKinds.findIndex((known) => known.digits === match.length)
      if (kind < 0) return match
      const known = this.ids[kind]!
      let id = known.get(match)
      if (id === undefined) known.set(match, id = known.size)
      found.push([kind, id])
      return tokenKinds[kind]!.mark
    })
    if (abstract.length < minimumProse) {
      column.values.push(abstract)
      for (const [kind, id] of found) column.refer(kind, id)
      return
    }
    let id = this.proseIds.get(local)
    if (id === undefined) {
      this.proseIds.set(local, id = this.proseIds.size)
      this.prose.values.push(abstract)
      for (const [kind, known] of found) this.prose.refer(kind, known)
    }
    column.values.push(proseMark)
    column.refer(proseKind, id)
  }

  write(out: ByteWriter): void {
    for (const known of this.ids) {
      out.varint(known.size)
      for (const token of known.keys()) out.bytes(hexToBytes(token))
    }
  }

  static read(input: ByteReader): ReadonlyArray<ReadonlyArray<string>> {
    return tokenKinds.map(({ digits }) => {
      const uuid = digits === 36
      return Array.from({ length: input.varint() }, () => bytesToHex(input.bytes(uuid ? 16 : digits / 2), uuid))
    })
  }
}

const escaped = (value: string): string => JSON.stringify(value).slice(1, -1)

/** Reads one column back. Tokens are restored; the run mark stays, because only the row knows its run. */
const readColumn = (
  count: number,
  text: ByteReader,
  binary: ByteReader,
  tokens: ReadonlyArray<ReadonlyArray<string>>
): ReadonlyArray<string> => {
  const kind = binary.varint()
  if (kind === columnKind.integer) {
    let previous = 0
    return Array.from({ length: count }, () => String(previous += binary.signed()))
  }
  const stored = text.text()
  const values = kind === columnKind.constant ? Array.from({ length: count }, () => stored) : stored.split("\n")
  if (values.length !== count) throw new RangeError(`column holds ${values.length} values, not ${count}`)
  const last = [-1, -1, -1, -1, -1]
  const token = (known: number): string => {
    last[known] = last[known]! + binary.signed()
    const found = tokens[known]?.[last[known]!]
    if (found === undefined) throw new RangeError("segment refers to a token it does not hold")
    return found
  }
  return values.map((value) =>
    value === proseMark ? token(proseKind) : value.replace(markPattern, (mark) => token(mark.charCodeAt(0) - 2))
  )
}

/** Assigns dense ids in order of first use. */
const dictionary = () => {
  const ids = new Map<string, number>()
  return {
    ids,
    of: (value: string): number => {
      let id = ids.get(value)
      if (id === undefined) ids.set(value, id = ids.size)
      return id
    }
  }
}

const derivedEventId = (row: Pick<Row, "runId" | "sourceId" | "sourceSeq">): string =>
  JournalEvent.makeEventId(
    row.runId as JournalEvent.RunId,
    row.sourceId as JournalEvent.SourceId,
    row.sourceSeq as JournalEvent.SourceSeq
  )

const sections = (parts: ReadonlyArray<Uint8Array>): Uint8Array<ArrayBuffer> => {
  const out = new ByteWriter()
  out.varint(magic)
  for (const part of parts) out.varint(part.length)
  for (const part of parts) out.bytes(part)
  return out.finish()
}

/** Encodes rows in the order given. Rows of one run must be adjacent and ascending by `seq`. */
export const encode = async (rows: ReadonlyArray<Row>): Promise<Uint8Array<ArrayBuffer>> => {
  const runs = dictionary()
  const types = dictionary()
  const shapes = dictionary()
  const index = new ByteWriter()
  const holes: Array<ReadonlyArray<Column>> = []
  const sources = new Column()
  const tokens = new Tokens()
  const shapeIds = new ByteWriter()
  const sourceSeqs = new ByteWriter()
  const eventIds = new ByteWriter()

  const addJson = (text: string, run: string): void => {
    // Text the scanner declines is one quoted leaf under a shape that says so.
    const { leaves, shape } = JsonShape.split(text) ?? { shape: undefined, leaves: [JSON.stringify(text)] }
    const id = shapes.of(shape === undefined ? `!${JsonShape.hole}` : `=${shape}`)
    const columns = holes[id] ??= leaves.map(() => new Column())
    leaves.forEach((leaf, at) => tokens.add(columns[at]!, leaf, run))
    shapeIds.varint(id)
  }

  const nextSourceSeq = new Map<string, number>()
  let previousSeq = -1
  let previousTime = 0
  rows.forEach((row, at) => {
    const known = runs.ids.size
    const run = runs.of(row.runId)
    const fresh = runs.ids.size > known
    if (!fresh && rows[at - 1]!.runId !== row.runId) throw new RangeError("rows of one run must be adjacent")
    index.varint(fresh ? 1 : 0)
    index.varint(row.seq - (fresh ? 0 : previousSeq + 1))
    index.signed(row.emittedAtMs - previousTime)
    index.varint(types.of(row.eventType))
    previousSeq = row.seq
    previousTime = row.emittedAtMs
    const runText = escaped(row.runId)
    tokens.add(sources, escaped(row.sourceId), runText)
    const producer = `${run}:${row.sourceId}`
    const expected = nextSourceSeq.get(producer) ?? 0
    sourceSeqs.signed(row.sourceSeq - expected)
    nextSourceSeq.set(producer, row.sourceSeq + 1)
    if (row.eventId !== derivedEventId(row)) {
      eventIds.varint(at + 1)
      eventIds.text(row.eventId)
    }
    addJson(row.payloadJson, runText)
    addJson(row.metaJson, runText)
  })
  eventIds.varint(0)

  const names = new ByteWriter()
  for (const { ids } of [runs, types]) {
    names.varint(ids.size)
    for (const value of ids.keys()) names.text(value)
  }
  const head = new ByteWriter()
  head.varint(rows.length)
  head.bytes(names.finish())
  head.bytes(index.finish())

  const text = new ByteWriter()
  text.varint(shapes.ids.size)
  for (const shape of shapes.ids.keys()) text.text(shape)
  const binary = new ByteWriter()
  for (const part of [shapeIds, sourceSeqs, eventIds]) binary.bytes(part.finish())
  binary.varint(tokens.prose.values.length)
  for (const column of [tokens.prose, sources, ...holes.flat()]) column.write(text, binary)
  const digests = new ByteWriter()
  tokens.write(digests)

  const [packedHead, packedBinary, packedText] = await Promise.all([
    deflate(head.finish()),
    deflate(binary.finish()),
    deflate(text.finish())
  ])
  return sections([packedHead, packedBinary, packedText, digests.finish()])
}

const readSections = (bytes: Uint8Array): ReadonlyArray<Uint8Array<ArrayBuffer>> => {
  const input = new ByteReader(bytes)
  if (input.varint() !== magic) throw new RangeError("not a journal segment")
  const lengths = [input.varint(), input.varint(), input.varint(), input.varint()]
  return lengths.map((length) => input.bytes(length).slice())
}

/** Inflates only the directory: runs, sequences, times and types. */
export const decodeIndex = async (bytes: Uint8Array): Promise<Index> => {
  const input = new ByteReader(await inflate(readSections(bytes)[0]!))
  const count = input.varint()
  const runIds = Array.from({ length: input.varint() }, () => input.text())
  const typeNames = Array.from({ length: input.varint() }, () => input.text())
  const runs = new Uint32Array(count)
  const seqs = new Float64Array(count)
  const times = new Float64Array(count)
  const types = new Uint32Array(count)
  let run = -1
  let previousSeq = -1
  let previousTime = 0
  for (let at = 0; at < count; at++) {
    const fresh = input.varint() === 1
    if (fresh) run++
    runs[at] = run
    previousSeq = seqs[at] = input.varint() + (fresh ? 0 : previousSeq + 1)
    previousTime = times[at] = previousTime + input.signed()
    types[at] = input.varint()
  }
  return { count, runIds, runs, seqs, times, typeNames, types }
}

/** Decodes a whole segment. Rows are assembled on request, so reading one costs one. */
export const decode = async (bytes: Uint8Array): Promise<Segment> => {
  const [, packedBinary, packedText, tokenBytes] = readSections(bytes)
  const [index, binaryBytes, textBytes] = await Promise.all([
    decodeIndex(bytes),
    inflate(packedBinary!),
    inflate(packedText!)
  ])
  const { count, runIds, runs, seqs, times, typeNames, types } = index
  const binary = new ByteReader(binaryBytes)
  const text = new ByteReader(textBytes)

  // Payload and meta share one shape table; a shape's n-th use holds the n-th value of each of its columns.
  const shapes = Array.from({ length: text.varint() }, () => text.text())
  const uses = new Uint32Array(shapes.length)
  const shapeOf = new Uint32Array(count * 2)
  const ordinal = new Uint32Array(count * 2)
  for (let at = 0; at < count * 2; at++) {
    const shape = binary.varint()
    shapeOf[at] = shape
    ordinal[at] = uses[shape]!
    uses[shape] = uses[shape]! + 1
  }
  const sourceDeltas = Float64Array.from({ length: count }, () => binary.signed())
  const eventIds = new Map<number, string>()
  for (let at = binary.varint(); at !== 0; at = binary.varint()) eventIds.set(at - 1, binary.text())

  const digests = Tokens.read(new ByteReader(tokenBytes!))
  const prose = readColumn(binary.varint(), text, binary, digests)
  const tokens = [...digests, prose]
  const sources = readColumn(count, text, binary, tokens)
  const parts = shapes.map((shape) => shape.slice(1).split(JsonShape.hole))
  const holes = parts.map((pieces, shape) =>
    Array.from({ length: pieces.length - 1 }, () => readColumn(uses[shape]!, text, binary, tokens))
  )

  const runTexts = runIds.map(escaped)
  const sourceSeqs = new Float64Array(count)
  const nextSourceSeq = new Map<string, number>()
  for (let at = 0; at < count; at++) {
    const producer = `${runs[at]}:${sources[at]}`
    sourceSeqs[at] = (nextSourceSeq.get(producer) ?? 0) + sourceDeltas[at]!
    nextSourceSeq.set(producer, sourceSeqs[at]! + 1)
  }

  const json = (slot: number, run: string): string => {
    const shape = shapeOf[slot]!
    const at = ordinal[slot]!
    const value = JsonShape.join(parts[shape]!, (index) => holes[shape]![index]![at]!.replaceAll(ownRun, () => run))
    return shapes[shape]!.startsWith("!") ? JSON.parse(value) as string : value
  }

  return {
    index,
    row: (at) => {
      const run = runs[at]!
      const identity = {
        runId: runIds[run]!,
        sourceId: JSON.parse(`"${sources[at]!.replaceAll(ownRun, () => runTexts[run]!)}"`) as string,
        sourceSeq: sourceSeqs[at]!
      }
      return {
        ...identity,
        seq: seqs[at]!,
        eventId: eventIds.get(at) ?? derivedEventId(identity),
        emittedAtMs: times[at]!,
        eventType: typeNames[types[at]!]!,
        payloadJson: json(at * 2, runTexts[run]!),
        metaJson: json(at * 2 + 1, runTexts[run]!)
      }
    }
  }
}
