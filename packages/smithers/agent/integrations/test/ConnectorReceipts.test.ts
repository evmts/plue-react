import { describe, expect, it } from "vitest"
import { examples, operations } from "../src/connectors/Catalog.ts"

type Entry = {
  readonly operation: (typeof operations)[number]
  readonly example: (typeof examples)[number]
}

const entry = (service: string, name: string): Entry => {
  const index = operations.findIndex((op) => op.service === service && op.name === name)
  if (index < 0) throw new Error(`Missing operation ${service}.${name}`)
  const operation = operations[index]
  const example = examples[index]
  if (operation === undefined || example === undefined) {
    throw new Error(`Missing catalog entry ${service}.${name}`)
  }
  return { operation, example }
}

const asRecord = (value: unknown): Readonly<Record<string, unknown>> => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Expected object fixture")
  }
  return value as Readonly<Record<string, unknown>>
}

const asArray = (value: unknown): ReadonlyArray<unknown> => {
  if (!Array.isArray(value)) throw new Error("Expected array fixture")
  return value
}

const withBody = (
  reply: Entry["example"]["reply"],
  body: unknown,
  headers?: Readonly<Record<string, string>>
): Entry["example"]["reply"] => {
  const nextHeaders = headers ?? reply.headers
  return nextHeaders === undefined
    ? { status: reply.status, body }
    : { status: reply.status, headers: nextHeaders, body }
}

const withSheetHeaders = (
  reply: Entry["example"]["reply"],
  headers: ReadonlyArray<unknown>
): Entry["example"]["reply"] => {
  const body = asRecord(reply.body)
  const ranges = asArray(body["valueRanges"])
  const [headerRange, ...rest] = ranges
  const headerEntry = asRecord(headerRange)
  const headerValueRange = asRecord(headerEntry["valueRange"])
  return withBody(reply, {
    ...body,
    valueRanges: [
      {
        ...headerEntry,
        valueRange: {
          ...headerValueRange,
          values: [headers]
        }
      },
      ...rest
    ]
  })
}

describe("trello moveCard receipt", () => {
  const { operation, example } = entry("trello", "moveCard")

  it("keeps the valid example output unchanged", () => {
    expect(operation.request(example.input)).toEqual(example.request)
    expect(operation.decode(example.reply, example.input)).toEqual(example.expected)
  })

  it("rejects a mismatched card id on response", () => {
    const card = asRecord(example.reply.body)
    const reply = withBody(example.reply, {
      ...card,
      id: "65a1f0c2d4e5f6a7b8c9d099"
    })
    expect(() => operation.decode(reply, example.input)).toThrow("Invalid field")
  })
})

describe("google-sheets readRows receipt", () => {
  const { operation, example } = entry("google-sheets", "readRows")

  it("keeps the valid unique-header example output unchanged", () => {
    expect(operation.request(example.input)).toEqual(example.request)
    expect(operation.decode(example.reply, example.input)).toEqual(example.expected)
  })

  it("rejects duplicate key column names instead of matching first and returning last", () => {
    const reply = withSheetHeaders(example.reply, ["Lead ID", "Name", "Status", "Lead ID"])
    expect(() => operation.decode(reply, example.input)).toThrow("Invalid field")
  })

  it("rejects duplicate non-key column names", () => {
    const reply = withSheetHeaders(example.reply, ["Lead ID", "Name", "Status", "Status"])
    expect(() => operation.decode(reply, example.input)).toThrow("Invalid field")
  })

  it("rejects duplicate column names after string normalization", () => {
    const duplicateEmpty = withSheetHeaders(example.reply, ["Lead ID", "", "Status", ""])
    expect(() => operation.decode(duplicateEmpty, example.input)).toThrow("Invalid field")

    const duplicateNumeric = withSheetHeaders(example.reply, ["Lead ID", 1, "1", "Owner"])
    expect(() => operation.decode(duplicateNumeric, example.input)).toThrow("Invalid field")
  })
})

describe("gitlab listMergeRequestPipelines receipt", () => {
  const { operation, example } = entry("gitlab", "listMergeRequestPipelines")
  const samplePipelines = asArray(example.reply.body)
  const matchingPipeline = asRecord(samplePipelines[0])
  const stalePipeline = asRecord(samplePipelines[1])

  const makeStalePage = (count: number) =>
    Array.from({ length: count }, (_, index) => ({
      ...stalePipeline,
      id: 600 - index,
      iid: 136 - index,
      web_url: `https://gitlab.example.com/acme/storefront/-/pipelines/${600 - index}`
    }))

  it("keeps non-truncated output unchanged", () => {
    expect(operation.request(example.input)).toEqual(example.request)
    expect(operation.decode(example.reply, example.input)).toEqual(example.expected)

    const withEmptyNext = withBody(example.reply, example.reply.body, {
      ...(example.reply.headers ?? {}),
      "x-next-page": ""
    })
    expect(operation.decode(withEmptyNext, example.input)).toEqual(example.expected)
  })

  it("marks 100 returned pipelines before filtering as possibly truncated when filtered result is empty", () => {
    const reply = withBody(example.reply, makeStalePage(100))
    expect(operation.decode(reply, example.input)).toEqual({
      pipelines: [],
      truncated: true
    })
  })

  it("includes nextPage when x-next-page header is present on a 100-pipeline page", () => {
    const reply = withBody(example.reply, makeStalePage(100), {
      ...(example.reply.headers ?? {}),
      "x-next-page": "2"
    })
    expect(operation.decode(reply, example.input)).toEqual({
      pipelines: [],
      truncated: true,
      nextPage: "2"
    })
  })

  it("handles x-next-page case-insensitively on partial and full pages", () => {
    const partialWithNext = withBody(example.reply, example.reply.body, {
      ...(example.reply.headers ?? {}),
      "X-Next-Page": "2"
    })
    expect(operation.decode(partialWithNext, example.input)).toEqual({
      ...example.expected,
      truncated: true,
      nextPage: "2"
    })

    const fullWithMatch = withBody(
      example.reply,
      [matchingPipeline, ...makeStalePage(99)],
      {
        ...(example.reply.headers ?? {}),
        "X-Next-Page": "2"
      }
    )
    expect(operation.decode(fullWithMatch, example.input)).toEqual({
      ...example.expected,
      truncated: true,
      nextPage: "2"
    })
  })

  it("reports fewer than 100 stale pipelines without x-next-page as complete", () => {
    const reply = withBody(example.reply, makeStalePage(99))
    expect(operation.decode(reply, example.input)).toEqual({
      pipelines: []
    })
  })
})
