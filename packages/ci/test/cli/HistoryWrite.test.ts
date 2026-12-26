import * as Effect from "effect/Effect"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { expect, it } from "vitest"
import { historyWrite } from "../../src/cli/HistoryWrite.vibe"
import { remove, temporary } from "./repo.ts"

it("serializes read-modify-write and releases the history lease after failure", async () => {
  const dir = temporary("history")
  const file = join(dir, "history.json")
  const other = new DatabaseSync(file + ".lock.sqlite")
  try {
    writeFileSync(file, "0")
    const increment = historyWrite(file, Effect.gen(function*() {
      const value = Number(readFileSync(file, "utf8"))
      expect(() => other.exec("BEGIN IMMEDIATE")).toThrow(/locked/)
      yield* Effect.yieldNow
      writeFileSync(file, String(value + 1))
    }))
    await Effect.runPromise(Effect.all([increment, increment], { concurrency: "unbounded" }))
    expect(readFileSync(file, "utf8")).toBe("2")
    expect(await Effect.runPromise(Effect.flip(historyWrite(file, Effect.fail("write failed"))))).toBe("write failed")
    other.exec("BEGIN IMMEDIATE")
    // A busy store must leave the existing history intact.
    await expect(Effect.runPromise(increment)).rejects.toThrow()
    expect(readFileSync(file, "utf8")).toBe("2")
    other.exec("ROLLBACK")
    await Effect.runPromise(increment)
    expect(readFileSync(file, "utf8")).toBe("3")
  } finally {
    other.close()
    remove(dir)
  }
})
