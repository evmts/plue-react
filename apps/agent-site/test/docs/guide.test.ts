import * as Option from "effect/Option"
import { expect, test } from "vitest"
import * as Wire from "../../src/bridge/Wire.ts"
import { FailureCode, RunEvent } from "../../src/contract.ts"
import { copy } from "../../src/copy.ts"
import { DEMO_LIMITS, LOCAL_LIMITS } from "../../src/limits.ts"
import { code, fences, GUIDE, read, section, table } from "./markdown.ts"

const guide = read(GUIDE)

const bytes = (value: number) => value >= 1_048_576 ? `${value / 1_048_576} MiB` : `${value / 1_024} KiB`
const duration = (ms: number) => ms >= 60_000 ? `${ms / 60_000} minutes` : `${ms / 1_000} seconds`

test("the limits are the ones the page and the bridge enforce", () => {
  const written = Object.fromEntries(table(section(guide, "Limits")).map(([name, demo, local]) => [name, [demo, local]]))
  const [demo, local] = [DEMO_LIMITS, LOCAL_LIMITS]
  expect(written).toEqual({
    "Message": [bytes(demo.inputBytes), bytes(local.inputBytes)],
    "Output": [bytes(demo.outputBytes), bytes(local.outputBytes)],
    "Steps": [`${demo.steps} model turns`, `${local.steps} tool calls`],
    "Time": [duration(demo.wallMs), duration(local.wallMs)],
    "Runs at once": [String(demo.concurrent), String(local.concurrent)]
  })
})

test("every failure code is explained once, beside the words the page shows for it", () => {
  const rows = table(section(guide, "Failure codes"))
  expect(rows.map(([name]) => code(name!)).sort()).toEqual([...FailureCode.literals].sort())
  for (const [name, shown, cause, fix] of rows) {
    expect(shown).toBe(copy.failures[code(name!) as FailureCode])
    expect(cause).not.toBe("")
    expect(fix).not.toBe("")
  }
})

/** The `jsonl` blocks of the protocol section: what the page sends, then what the bridge sends. */
const frames = fences(section(guide, "The page and the bridge")).filter(({ language }) => language === "jsonl").map(({ body }) => body.split("\n"))

test("the documented frames are the ones the bridge and the page read", () => {
  const [toBridge, toPage, ...rest] = frames
  expect(rest).toEqual([])
  const sent = toBridge!.map((frame) => Option.getOrThrowWith(Wire.decodeToBridge(frame), () => new Error(`the bridge refuses ${frame}`)))
  const received = toPage!.map((frame) => Option.getOrThrowWith(Wire.decodeToPage(frame), () => new Error(`the page refuses ${frame}`)))
  // Every kind of frame and of event is shown.
  const kinds = (union: { readonly members: ReadonlyArray<{ readonly fields: { readonly type: { readonly literal: string } } }> }) =>
    union.members.map((member) => member.fields.type.literal).sort()
  const shown = (each: ReadonlyArray<{ readonly type: string }>) => [...new Set(each.map(({ type }) => type))].sort()
  expect(shown(sent)).toEqual(kinds(Wire.ToBridge))
  expect(shown(received)).toEqual(kinds(Wire.ToPage))
  expect(shown(received.flatMap((frame) => frame.type === "event" ? [frame.event] : []))).toEqual(kinds(RunEvent))
})

test("the port, the path, the subprotocol and the pairing link are the bridge's", () => {
  const wire = section(guide, "The page and the bridge")
  expect(wire).toContain(`\`ws://127.0.0.1:${Wire.DEFAULT_PORT}${Wire.PATH}\``)
  expect(wire).toContain(`\`${Wire.SUBPROTOCOL}\``)
  const links = [...guide.matchAll(/#connect=([^\s`]+)/g)].map((match) => match[1]!)
  expect(links.length).toBeGreaterThan(0)
  for (const link of links) {
    const [port, code, ...rest] = link.split(".")
    expect([port, rest], link).toEqual([String(Wire.DEFAULT_PORT), []])
    expect(Wire.isCode(code!), link).toBe(true)
  }
})
