import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { test } from "node:test"
import { childReads, trace } from "../trace.mjs"

const skip = spawnSync("strace", ["-V"]).error ? "strace is not installed" : false
test("sees a file only a child process opened, and not what Vitest opened", { skip }, () => {
  const root = mkdtempSync(join(tmpdir(), "behavior-child-"))
  mkdirSync(join(root, "src"))
  mkdirSync(join(root, "test"))
  symlinkSync(dirname(dirname(createRequire(import.meta.url).resolve("vitest/package.json"))), join(root, "node_modules"))
  writeFileSync(join(root, "src/a.txt"), "a")
  writeFileSync(join(root, "src/b.ts"), "export const b = 1")
  writeFileSync(join(root, "test/child.test.ts"), `import { execFileSync } from "node:child_process"
import { expect, test } from "vitest"
import { b } from "../src/b.ts"
test("child", () => expect(execFileSync("sh", ["-c", "cd src && (cat a.txt)"], { encoding: "utf8" }) + b).toBe("a1"))`)
  assert.deepEqual(trace(root, "test/child.test.ts"), ["src/a.txt"])
})
test("joins calls that strace printed in two halves", () => {
  const log = `1 execve("/node", ["node", "/r/node_modules/vitest/dist/workers/forks.js"], 0x1) = 0
1 vfork( <unfinished ...>
2 execve("/bin/cat", ["cat"], 0x1) = 0
1 <... vfork resumed>) = 2
2 openat(AT_FDCWD, "src/x", O_RDONLY <unfinished ...>
1 openat(AT_FDCWD, "src/own", O_RDONLY) = 3
2 <... openat resumed>) = 3
2 openat(AT_FDCWD, "src/missing", O_RDONLY) = -1 ENOENT (No such file or directory)`
  assert.deepEqual(childReads(log, "/r"), ["src/x"])
})
