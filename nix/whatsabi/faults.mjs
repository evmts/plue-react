// Run in a disposable copy of WhatsABI. Prove that warm hits cannot hide
// a type error, an assertion failure, or a missing declaration artifact.
import assert from "node:assert/strict"
import { appendFileSync, readFileSync, unlinkSync, writeFileSync } from "node:fs"
import { session } from "./validate.mjs"

assert.equal(process.cwd(), process.env.SMITHERS_REPLAY_ROOT)
process.env.SKIP_CACHED = "1"
for (const [file, change, expected] of [
  ["src/abi.ts", '\nexport const broken: number = "abc"\n', /TS2322/],
  ["src/__tests__/abi.test.ts", '\nit("broken", () => expect(1).toBe(0))\n', /Test failed|Vitest failed/],
  ["lib.types/abi.d.ts", null, /Build outputs changed/],
]) {
  const worker = await session()
  try {
    await worker.validate()
    const bytes = readFileSync(file)
    try {
      if (change === null) unlinkSync(file)
      else appendFileSync(file, change)
      await assert.rejects(worker.validate(), expected)
      console.log("Detected", file)
    } finally {
      writeFileSync(file, bytes)
    }
  } finally {
    await worker.close()
  }
  process.exitCode = 0
}
