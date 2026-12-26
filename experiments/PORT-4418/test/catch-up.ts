/**
 * Catches a store's cause index up in a process of its own, to be raced or
 * killed: `catch-up.ts <file> <page> <safe|unsafe> [statement]`. Says `ready`
 * just before it starts and `done` when it is current.
 *
 * With `statement`, the process sends itself SIGKILL just before it would run
 * that statement, counted from `ready`: a real kill at an exact place.
 *
 * `unsafe` is the negative control: the same code with every statement
 * committed on its own, which a kill must be able to break.
 */

import { DurableWriter } from "@smthrs/database/DurableWriter"
import * as Effect from "effect/Effect"
import { writeSync } from "node:fs"
import { StatementSync } from "node:sqlite"
import * as Store from "../bench/Store.ts"

const [, , filename, page, mode, statement] = process.argv

const killBefore = (target: number) => {
  let seen = 0
  const statements = StatementSync.prototype as unknown as Record<string, (...values: Array<unknown>) => unknown>
  for (const method of ["all", "get", "iterate", "run"]) {
    const original = statements[method]!
    statements[method] = function(this: unknown, ...values) {
      if (++seen === target) process.kill(process.pid, "SIGKILL")
      return original.apply(this, values)
    }
  }
}

await Store.run(filename!, { install: ["causes"] }, Effect.gen(function*() {
  const writer = yield* DurableWriter
  const separate: typeof writer = { ...writer, write: (effect) => effect as never }
  const index = yield* Store.causeIndex(Number(page)).pipe(
    mode === "unsafe" ? Effect.provideService(DurableWriter, separate) : (self) => self
  )
  writeSync(1, "ready\n")
  if (statement !== undefined) killBefore(Number(statement))
  while ((yield* index.catchUp).behind > 0) { /* the next page */ }
  writeSync(1, "done\n")
}))
