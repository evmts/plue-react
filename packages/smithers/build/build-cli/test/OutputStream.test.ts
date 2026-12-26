import { createHash } from "node:crypto"
import { inspect } from "node:util"
import { describe, expect, it } from "vitest"
import * as FailedTestFiles from "../src/internal/FailedTestFiles.ts"
import * as OutputStream from "../src/OutputStream.ts"

describe("bounded live subprocess output", () => {
  it("preserves counts and versions when credential-like names are public process switches", () => {
    const redact = OutputStream.redactor({ CLAUDE_CODE_CHILD_SESSION: "1", SMITHERS_OPENAI_AUTH: "chatgpt" })
    const message = "Found 1 error in v1.0.0; 10 tests passed using chatgpt"
    expect(redact(message)).toBe(message)
  })

  it("protects short and explicitly designated secrets without rewriting replacement markers", () => {
    const redact = OutputStream.redactor({ API_TOKEN: "private-value", SECRET: "A", OTHER_KEY: "a.b[0]" })
    expect(redact("private-value A a.b[0]")).toBe("[REDACTED] [REDACTED] [REDACTED]")
    expect(OutputStream.redactor({ CLAUDE_CODE_CHILD_SESSION: "1" }, ["CLAUDE_CODE_CHILD_SESSION"])("value 1"))
      .toBe("value [REDACTED]")
  })

  it("reassembles UTF-8 and split credentials before redacting", () => {
    const lines: Array<string> = []
    const observer = OutputStream.make({
      write: (stream, text) => lines.push(`${stream}: ${text}`),
      environment: { API_TOKEN: "private-value" }
    })
    observer.onStdout(Buffer.from("hello private-"))
    expect(lines).toEqual([])
    observer.onStdout(Buffer.from("value\nBearer abcd"))
    observer.onStdout(Buffer.from("efghijkl\n"))
    const encoded = Buffer.from("🦊\n")
    observer.onStderr(encoded.subarray(0, 2))
    observer.onStderr(encoded.subarray(2))
    observer.close()
    expect(lines.join("")).toContain("[REDACTED]")
    expect(lines.join("")).toContain("[REDACTED_TOKEN]")
    expect(lines.join("")).toContain("🦊")
    expect(lines.join("")).not.toContain("private-value")
    expect(lines.join("")).not.toContain("abcdefghijkl")
  })

  it("removes terminal injection, bounds lines, and flushes final fragments once", () => {
    const lines: Array<string> = []
    const observer = OutputStream.make({ write: (_stream, text) => lines.push(text), maximumLines: 2 })
    observer.onStdout(Buffer.from("\u001b[2Jone\n"))
    observer.onStderr(Buffer.from("two"))
    observer.close()
    observer.close()
    expect(lines).toEqual(["one\n", "two\n"])
    const bounded = OutputStream.make({ write: (_stream, text) => lines.push(text), maximumLines: 1 })
    bounded.onStdout(Buffer.from("a\nb\nc\n"))
    expect(lines.slice(2)).toEqual(["a\n", "… live output limit reached; captured task output is unchanged\n"])
    bounded.close()
    expect(lines.slice(4)).toEqual(["b\n", "c\n"])
  })

  it("ends a cut view with the newest lines, redacted, after a count of the lines left out", () => {
    const secret = "ZqSynthetic7Secret4Value9"
    const lines: Array<string> = []
    const observer = OutputStream.make({
      maximumLines: 2,
      lastLines: 4,
      environment: { API_TOKEN: secret },
      write: (stream, text) => lines.push(`${stream}:${text}`)
    })
    observer.onStdout(
      Buffer.from(["l0", "l1", "l2", `l3 ${secret}`, "l4", "5".repeat(1700), "password: \"", ""].join("\n"))
    )
    observer.onStderr(Buffer.from(`FAIL the cause ${secret}\n`))
    observer.onStdout(Buffer.from(`${secret}\n"\ndone\n`))
    // Nothing past the notice is written while the tool runs.
    expect(lines).toEqual([
      "stdout:l0\n",
      "stdout:l1\n",
      "stdout:… live output limit reached; captured task output is unchanged\n"
    ])
    observer.close()
    expect(lines.slice(3)).toEqual([
      "stdout:… 3 more lines not shown; the last 4 follow\n",
      `stdout:${"5".repeat(1600)} …\n`,
      "stderr:FAIL the cause [REDACTED]\n",
      "stdout:password: \"[REDACTED]\"\n",
      "stdout:done\n"
    ])
    expect(lines.join("")).not.toContain(secret)
  })

  it("preserves bounded V8 file and line hints from omitted coverage rows on each pipe", () => {
    const lines: Array<string> = []
    const observer = OutputStream.make({
      maximumLines: 1,
      lastLines: 1,
      environment: { API_TOKEN: "sensitive-name" },
      write: (stream, text) => lines.push(`${stream}:${text}`)
    })
    const row = (name: string, missing = "499") =>
      `  ${name}    |   99.37 |    99.27 |     100 |   99.34 | ${missing}   \n`
    observer.onStdout(Buffer.from(row("head.ts")))
    for (
      const name of [
        "sensitive-name.ts",
        "../other.ts",
        "/tmp/private.ts",
        "All files",
        "log.txt",
        "a".repeat(98) + ".ts"
      ]
    ) {
      observer.onStdout(Buffer.from(row(name)))
    }
    for (const missing of ["", "0", "4 private", "5-6,source", "1".repeat(100)]) {
      observer.onStdout(Buffer.from(row("skip.ts", missing)))
    }
    observer.onStdout(Buffer.from(row("skip.ts").replace("99.27", "101") + "private | message\n"))
    observer.onStdout(Buffer.from("full.ts | 100 | 100 | 100 | 100 | 42\n"))
    const chunk = Buffer.from(row("\u001b[31mcheck.ts\u001b[0m") + row("check.ts"))
    for (const byte of chunk) observer.onStdout(Buffer.from([byte]))
    observer.onStderr(Buffer.from(row("...edOverlay.ts", "...66-468,488-507")))
    for (let n = 1; n <= 6; n++) observer.onStdout(Buffer.from(row(`file${n}.vibe`, "2,5-6")))
    observer.onStdout(Buffer.from(row("tail.ts")))
    observer.close()
    expect(lines.filter((line) => line.includes("coverage gaps"))).toEqual([
      "stdout:… omitted coverage gaps: check.ts:499, file1.vibe:2,5-6, file2.vibe:2,5-6, file3.vibe:2,5-6, file4.vibe:2,5-6\n",
      "stderr:… omitted coverage gaps: ...edOverlay.ts:...66-468,488-507\n"
    ])
    expect(lines.at(-1)).toBe("stdout:" + row("tail.ts"))
    expect(lines.join("")).not.toContain("sensitive-name")
  })

  it("keeps the tail when the coverage hint writer fails", () => {
    const lines: Array<string> = []
    const observer = OutputStream.make({
      maximumLines: 0,
      lastLines: 1,
      write: (_, line) => {
        if (line.includes("coverage gaps")) throw new Error("closed")
        lines.push(line)
      }
    })
    observer.onStdout(Buffer.from("RunStore.ts | 100 | 99.74 | 100 | 100 | 1374\nfailed\n"))
    observer.close()
    expect(lines.at(-1)).toBe("failed\n")
  })

  it("reports one slowest test across pipes even when omitted from the live view", () => {
    const samples: Array<{ key: string; ms: number }> = []
    const output = OutputStream.make({
      environment: { API_TOKEN: "sensitive" },
      maximumLines: 1,
      lastLines: 1,
      write: () => {},
      onSlowestTest: (sample) => samples.push(sample)
    })
    output.onStdout(Buffer.from(" ✓ test/head.test.ts (2 tests) 3000ms\n"))
    output.onStderr(Buffer.from(" ❯ tests\\middle.spec.vibe (2 tests | 1 failed) 41"))
    output.onStderr(Buffer.from("10ms\n ✓ test/sensitive.test.ts (1 test) 9999ms\n"))
    output.onStdout(Buffer.from(" ✓ test/../bad.test.ts (1 test) 9998ms\n ✓ test/tail.test.ts (1 test) 3400ms"))
    output.close()
    output.close()
    expect(samples).toEqual([{ key: createHash("sha256").update("tests/middle.spec.vibe").digest("hex"), ms: 4110 }])
  })

  it("never lets a timing listener interrupt progress or report a subsecond file", () => {
    const lines: Array<string> = []
    const output = OutputStream.make({
      write: (_, line) => lines.push(line),
      onSlowestTest: () => {
        throw new Error("listener closed")
      }
    })
    output.onStdout(Buffer.from(" ✓ test/head.test.ts (1 test) 1000ms\n"))
    output.close()
    expect(lines).toEqual([" ✓ test/head.test.ts (1 test) 1000ms\n"])
    const samples: Array<unknown> = []
    const quick = OutputStream.make({ write: () => {}, onSlowestTest: (sample) => samples.push(sample) })
    quick.onStdout(Buffer.from(" ✓ test/head.test.ts (1 test) 999ms\n"))
    quick.close()
    expect(samples).toEqual([])
  })

  it("keeps the five longest distinct Vitest file times from each omitted pipe", () => {
    const lines: Array<string> = []
    const observer = OutputStream.make({
      maximumLines: 1,
      lastLines: 1,
      environment: { API_TOKEN: "private-value" },
      write: (pipe, line) => lines.push(`${pipe}:${line}`)
    })
    observer.onStdout(Buffer.from(" ✓ test/head.test.ts (1 test) 90000ms\n"))
    for (const n of [1, 3, 2, 6, 5, 4]) {
      observer.onStdout(Buffer.from(` ✓ test/${n}.test.ts (2 tests) ${n}000ms\n`))
    }
    for (const n of [9, 7]) {
      const chunk = Buffer.from(` \u001b[32m✓ test/3.test.ts\u001b[0m (2 tests | 1 skipped) ${n}000ms\n`)
      for (const byte of chunk) observer.onStdout(Buffer.from([byte]))
    }
    observer.onStderr(Buffer.from(" ❯ tests\\flow.spec.vibe (1 test | 1 failed) 1300ms\n"))
    for (
      const file of [
        "test/private-value.test.ts",
        "../test/bad.test.ts",
        "test/../bad.test.ts",
        "test/ignored.ts",
        "/test/abs.test.ts",
        "test/" + "a".repeat(300) + ".test.ts"
      ]
    ) {
      observer.onStderr(Buffer.from(` ✓ ${file} (1 test) 9999ms\n`))
    }
    observer.onStderr(
      Buffer.from(" ✓ test/title.test.ts (1 test) 30000ms private details\n ✓ test/fast.test.ts (1 test) 999ms\n")
    )
    observer.onStdout(Buffer.from(" ✓ test/tail.test.ts (1 test) 95000ms\n"))
    observer.close()
    expect(lines.filter((line) => line.includes("slowest"))).toEqual([
      "stdout:… slowest omitted test files: test/3.test.ts 9000ms, test/6.test.ts 6000ms, test/5.test.ts 5000ms, test/4.test.ts 4000ms, test/2.test.ts 2000ms\n",
      "stderr:… slowest omitted test files: tests/flow.spec.vibe 1300ms\n"
    ])
    expect(lines.join("")).not.toContain("private")
    expect(lines).toContain("stderr:… failed test files in omitted output: tests/flow.spec.vibe\n")
    expect(lines.at(-1)).toContain("test/tail.test.ts")
  })

  it("still reports failures and the tail if a timing summary cannot be written", () => {
    const lines: Array<string> = []
    const observer = OutputStream.make({
      maximumLines: 0,
      lastLines: 1,
      write: (_, line) => {
        if (line.includes("slowest")) throw new Error("closed")
        lines.push(line)
      }
    })
    observer.onStdout(Buffer.from(" ❯ test/bad.test.ts (2 tests | 1 failed) 1000ms\nend\n"))
    observer.close()
    expect(lines[1]).toBe("… failed test files in omitted output: test/bad.test.ts\n")
    expect(lines.at(-1)).toBe("end\n")
  })

  it("keeps failed suite paths from the omitted middle on their original pipes without test details", () => {
    const lines: Array<string> = []
    const observer = OutputStream.make({
      maximumLines: 1,
      lastLines: 2,
      environment: { API_TOKEN: "private-value" },
      write: (stream, text) => lines.push(`${stream}:${text}`)
    })
    observer.onStdout(Buffer.from("start\n\u001b[31m ❯ test/flow/Trans"))
    observer.onStdout(Buffer.from("form.test.ts (5 tests | 2 failed | 1 skipped) 12ms\u001b[0m\n"))
    observer.onStdout(
      Buffer.from(" FAIL  test/Report.test.ts > private test title\n FAIL  test/Report.test.ts > next\n")
    )
    observer.onStderr(Buffer.from(" FAIL  test\\WasiPreview1.test.ts > file operation\n"))
    observer.onStderr(Buffer.from(" FAIL  test/private-value.test.ts > redacted\n"))
    observer.onStdout(Buffer.from(" FAIL  /outside.test.ts\n FAIL  ../outside.test.ts\n"))
    observer.onStdout(Buffer.from(" ❯ test/ok.test.ts (2 tests | 1 skipped) 5ms\n"))
    observer.onStderr(Buffer.from("more output\n FAIL  test/tail.test.ts\nend\n"))
    expect(lines).toHaveLength(2)
    observer.close()
    observer.close()
    expect(lines.slice(2)).toEqual([
      "stdout:… failed test files in omitted output: test/flow/Transform.test.ts, test/Report.test.ts\n",
      "stderr:… failed test files in omitted output: test/WasiPreview1.test.ts\n",
      "stderr:… 9 more lines not shown; the last 2 follow\n",
      "stderr: FAIL  test/tail.test.ts\n",
      "stderr:end\n"
    ])
  })

  it("reports only the first matching omitted Vitest frame for a file on each pipe", () => {
    const lines: Array<readonly ["stdout" | "stderr", string]> = []
    const observer = OutputStream.make({
      maximumLines: 0,
      lastLines: 1,
      environment: { API_TOKEN: "private-value" },
      write: (stream, text) => lines.push([stream, text])
    })
    observer.onStderr(Buffer.from(" FAIL  test/NativeSandbox.test.ts > private title\n"))
    observer.onStderr(Buffer.from(" FAIL  test/private-value.test.ts > redacted\n"))
    for (
      const frame of [
        "test/private-value.test.ts:1:1",
        "/tmp/test/NativeSandbox.test.ts:1:1",
        "test/unrelated.test.ts:1:1",
        "test/NativeSandbox.test.ts:1:1 extra data",
        "test/NativeSandbox.test.ts:1:0",
        "test/NativeSandbox.test.ts:123456789:2"
      ]
    ) {
      observer.onStderr(Buffer.from(" ❯ " + frame + "\n"))
    }
    const frame = Buffer.from(" ❯ \u001b[33mtest/NativeSandbox.test.ts:252:45\u001b[0m\n")
    for (const byte of frame) observer.onStderr(Buffer.from([byte]))
    observer.onStderr(Buffer.from(" ❯ test/NativeSandbox.test.ts:260:3\n"))
    observer.onStdout(Buffer.from(" ❯ test/NativeSandbox.test.ts:4:1\n"))
    observer.onStdout(Buffer.from(" FAIL  tests\\other.spec.vibe > title\n ❯ tests\\other.spec.vibe:8:2\nend\n"))
    observer.close()
    expect(lines.filter(([, line]) => line.includes("test frame"))).toEqual([
      ["stdout", "… first omitted test frame: tests/other.spec.vibe:8:2\n"],
      ["stderr", "… first omitted test frame: test/NativeSandbox.test.ts:252:45\n"]
    ])
    expect(lines.flat().join("")).not.toMatch(/private|extra data|unrelated/)
    expect(FailedTestFiles.fromAttempt(lines)).toBe("tests/other.spec.vibe, test/NativeSandbox.test.ts")
    expect(FailedTestFiles.attemptDetails(lines).frame).toBe("tests/other.spec.vibe:8:2")
    expect(lines.at(-1)).toEqual(["stdout", "end\n"])
  })

  it("keeps a location for each omitted failing file without exposing assertions or changing the retry key", () => {
    const lines: Array<readonly ["stdout" | "stderr", string]> = []
    const observer = OutputStream.make({
      maximumLines: 0,
      lastLines: 1,
      environment: { API_TOKEN: "secret-name" },
      write: (stream, text) => lines.push([stream, text])
    })
    const first = "test/FindingStore.test.ts"
    const second = "test/GeneratedFile.test.ts"
    observer.onStderr(Buffer.from([
      " FAIL  " + first + " > private title",
      " ❯ " + first + ":266:26",
      " FAIL  " + first + " > another private title",
      " ❯ " + first + ":268:7",
      " FAIL  test/secret-name.test.ts > private",
      " ❯ test/secret-name.test.ts:18:2",
      " FAIL  test\\GeneratedFile.test.ts > private",
      " ❯ " + second + ":120:8 private assertion",
      " ❯ " + second + ":141:45",
      "tail",
      ""
    ].join("\n")))
    observer.close()
    expect(lines.filter(([, line]) => line.includes("test frame"))).toEqual([
      ["stderr", "… first omitted test frame: " + first + ":266:26\n"],
      ["stderr", "… first omitted test frame: " + second + ":141:45\n"]
    ])
    expect(lines.flat().join("")).not.toMatch(/private|secret-name|268:7|120:8/)
    expect(FailedTestFiles.attemptDetails(lines)).toEqual({
      summary: first + ", " + second,
      frame: first + ":266:26",
      key: createHash("sha256").update(first).digest("hex")
    })
    expect(lines.at(-1)).toEqual(["stderr", "tail\n"])
  })

  it("keeps the first matching location in the discarded log only on the pipe that reported the failure", () => {
    const file = "test/cli/Saved.test.ts"
    const lines = [
      ["stderr", " FAIL  " + file + " > private title"],
      ["stdout", " ❯ " + file + ":1:2"],
      ["stderr", " ❯ " + file + ":0:3"],
      ["stderr", " ❯ " + file + ":5:3 assertion details"],
      ["stderr", " ❯ test/other.test.ts:8:2"],
      ["stderr", " ❯ /tmp/" + file + ":9:4"],
      ["stderr", "… first omitted test frame: test/../bad.test.ts:2:4"],
      ["stdout", "… first omitted test frame: test/injected.test.ts (1 test | 1 failed)"],
      ["stdout", " ❯ test/injected.test.ts:4:8"],
      ["stderr", "… failed test files in omitted output: test/../bad.test.ts"]
    ] as const
    expect(FailedTestFiles.attemptDetails(lines).frame).toBeUndefined()
    const details = FailedTestFiles.attemptDetails([
      ...lines,
      ["stderr", " ❯ test\\cli\\Saved.test.ts:216:20\n"],
      ["stderr", " ❯ " + file + ":240:4"]
    ])
    expect(details).toEqual({
      summary: file,
      key: createHash("sha256").update(file).digest("hex"),
      frame: file + ":216:20"
    })
  })

  it("keeps the failure list and tail if a test frame cannot be written", () => {
    const lines: Array<string> = []
    const observer = OutputStream.make({
      maximumLines: 0,
      lastLines: 1,
      write: (_, line) => {
        if (line.includes("test frame")) throw new Error("closed")
        lines.push(line)
      }
    })
    observer.onStdout(Buffer.from(" FAIL  test/file.test.ts\n ❯ test/file.test.ts:17:6\nlast\n"))
    observer.close()
    expect(lines).toContain("… failed test files in omitted output: test/file.test.ts\n")
    expect(lines.at(-1)).toBe("last\n")
  })

  it("separates case time from the discarded attempt and reads position-only reports", () => {
    const item = { backend: "sqlite" as const, index: 1, total: 8 }
    expect(FailedTestFiles.caseSummary(item)).toBe("sqlite case 1 of 8")
    const failure = { ...item, reason: "failure" as const }
    expect(FailedTestFiles.caseSummary(failure)).toBe("sqlite case 1 of 8 (failure)")
    for (const ms of [-1, 1.5, 86_400_000]) {
      expect(FailedTestFiles.portableCase({ ...failure, ms })).toEqual(failure)
    }
    expect(FailedTestFiles.caseSummary({ ...failure, ms: 0 })).toBe("sqlite case 1 of 8 (failure, 0ms)")
  })

  it("keeps only a bounded storage case tied to the first failed test file", () => {
    const file = "test/Workspace.test.ts"
    const header = "AggregateError: Storage matrix failed (sqlite) — " + file + ", test/B.test.ts · "
    const read = (detail: string) => FailedTestFiles.attemptDetails([["stderr", header + detail]])
    const report = read("file 1 case 63 of 98 (failure, 342ms), file 2 case 1 of 3 (timeout)")
    expect(report.discardedCase).toEqual({ backend: "sqlite", index: 63, total: 98, reason: "failure", ms: 342 })
    expect(report.key).toBe(createHash("sha256").update(file).digest("hex"))
    const first = "file 1 case 1 of 1 (assertion)"
    const other = header.replace("sqlite", "postgres") + first
    expect(FailedTestFiles.attemptDetails([["stderr", other]]).discardedCase)
      .toEqual({ backend: "postgres", index: 1, total: 1, reason: "assertion" })
    expect(read("file 1 case 1 of 3 (timeout, 0ms)").discardedCase).toEqual({
      backend: "sqlite",
      index: 1,
      total: 3,
      reason: "timeout",
      ms: 0
    })
    for (
      const detail of [
        "file 1 case 9 of 8 (failure)",
        "file 1 case 0 of 2 (failure)",
        "file 2 case 3 of 5 (failure)",
        "file 1 case 1 of 1000000 (timeout)",
        "file 1 case 1 of 1 (private title)",
        "file 1 case 1 of 1 (timeout, 86400000ms)",
        "file 1 case 1 of 1 (failure, 19ms private)",
        first + " junk"
      ]
    ) expect(read(detail).discardedCase).toBeUndefined()
    for (const line of [other, other.replace(file, "../bad.test.ts")]) {
      const result = FailedTestFiles.attemptDetails([["stdout", "FAIL test/Other.test.ts > first"], ["stderr", line]])
      expect(result.discardedCase).toBeUndefined()
    }
  })

  it("limits discarded attempts to distinct relative test paths from the head, omitted middle and tail", () => {
    const lines: Array<readonly ["stdout" | "stderr", string]> = []
    const observer = OutputStream.make({
      maximumLines: 1,
      lastLines: 2,
      environment: { API_TOKEN: "private-value" },
      write: (stream, line) => lines.push([stream, line])
    })
    observer.onStdout(Buffer.from(" FAIL test/first.test.ts > title\n"))
    observer.onStderr(Buffer.from(" FAIL tests\\middle.spec.js > reason\nmore\n"))
    observer.onStderr(
      Buffer.from("AggregateError: Storage matrix failed (postgres) — test/log.test.ts · file 1 case 3 of 5\n")
    )
    observer.onStdout(Buffer.from(" FAIL test/private-value.test.ts > assertion\n"))
    observer.close()
    const summary: string = FailedTestFiles.fromAttempt(lines)
    expect(summary).toBe("test/first.test.ts, tests/middle.spec.js, test/log.test.ts")
    expect(FailedTestFiles.attemptDetails(lines)).toEqual({
      summary: "test/first.test.ts, tests/middle.spec.js, test/log.test.ts",
      key: createHash("sha256").update("test/first.test.ts").digest("hex")
    })
    expect(
      FailedTestFiles.attemptDetails([
        [
          "stderr",
          "… failed test files in omitted output: /outside.test.js, test/../bad.test.ts, test/a.test.ts > title"
        ],
        ["stderr", "Storage matrix failed (sqlite) — test/a.test.ts, src/b.spec.vibe (+3 more)"],
        ["stdout", " FAIL test/a.test.ts > assertion\n"],
        ["stdout", "Storage matrix failed (merge)"]
      ]).summary
    ).toBe("test/a.test.ts, src/b.spec.vibe")
    expect(FailedTestFiles.fromAttempt([])).toBe("")
    expect(FailedTestFiles.attemptDetails([])).toEqual({ summary: "", key: undefined })
  })

  it("handles byte-split color codes before redacting and recognizing a failed file", () => {
    const lines: Array<string> = []
    const observer = OutputStream.make({
      maximumLines: 1,
      lastLines: 1,
      environment: { API_TOKEN: "private-value" },
      write: (_, text) => lines.push(text)
    })
    const bytes = Buffer.from(
      "private-\u001b[31mvalue\u001b[0m\n ❯ \u001b[1;31mtest/file.test.ts\u001b[0m (1 test | 1 failed)\n"
    )
    for (const byte of bytes) observer.onStdout(Buffer.from([byte]))
    observer.onStdout(Buffer.from("end\u001b"))
    observer.close()
    expect(lines[0]).toBe("[REDACTED]\n")
    expect(lines[2]).toBe("… failed test files in omitted output: test/file.test.ts\n")
    expect(lines.at(-1)).toBe("end\n")
  })

  it("bounds omitted locations by the admitted names even when the frames come last", () => {
    const lines: Array<string> = []
    const observer = OutputStream.make({ maximumLines: 0, lastLines: 1, write: (_, text) => lines.push(text) })
    for (let i = 0; i < 40; i++) observer.onStderr(Buffer.from(` FAIL  test/${i}.test.ts > title\n`))
    for (let i = 39; i >= 0; i--) observer.onStderr(Buffer.from(` ❯ test/${i}.test.ts:7:4\n`))
    observer.onStderr(Buffer.from("tail\n"))
    observer.close()
    expect(lines.filter((line) => line.startsWith(FailedTestFiles.framePrefix))).toEqual(
      Array.from({ length: 32 }, (_, i) => `… first omitted test frame: test/${31 - i}.test.ts:7:4\n`)
    )
  })

  it("bounds the failure list and reports when additional names do not fit", () => {
    const lines: Array<string> = []
    const observer = OutputStream.make({ maximumLines: 0, lastLines: 1, write: (_, line) => lines.push(line) })
    for (let i = 0; i < 100; i++) observer.onStdout(Buffer.from(` FAIL  test/${i}.spec.ts > reason\n`))
    observer.onStdout(Buffer.from("end\n"))
    observer.close()
    expect(lines).toHaveLength(4)
    expect(lines[1]).toContain("test/31.spec.ts, …")
    expect(lines[1]).not.toContain("test/32.spec.ts")
    expect(lines[3]).toBe("end\n")
  })

  it("preserves the tail when a summary write fails and clips long lists at a file boundary", () => {
    const lines: Array<string> = []
    const observer = OutputStream.make({
      maximumLines: 0,
      lastLines: 1,
      write: (stream, line) => {
        if (stream === "stderr") throw new Error("pipe closed")
        lines.push(line)
      }
    })
    const directory = "nested/".repeat(100)
    observer.onStdout(Buffer.from("begin\n"))
    observer.onStderr(Buffer.from(" FAIL  test/failure.test.ts\n"))
    for (const file of ["a", "b", "c"]) observer.onStdout(Buffer.from(` FAIL  test/${directory}${file}.test.ts\n`))
    observer.onStdout(Buffer.from("tail\n"))
    observer.close()
    expect(lines[1]).toBe(
      `… failed test files in omitted output: test/${directory}a.test.ts, test/${directory}b.test.ts, …\n`
    )
    expect(lines.at(-1)).toBe("tail\n")
  })

  it("keeps a writer that fails on the last lines from failing the close", () => {
    const lines: Array<string> = []
    const observer = OutputStream.make({
      maximumLines: 1,
      write: (_stream, text) => {
        if (text === "b\n") throw new Error("terminal closed")
        lines.push(text)
      }
    })
    observer.onStdout(Buffer.from("a\nb\nc\n"))
    expect(() => observer.close()).not.toThrow()
    expect(lines).toEqual(["a\n", "… live output limit reached; captured task output is unchanged\n"])
  })

  it("redacts each line of a multiline known secret", () => {
    const lines: Array<string> = []
    const observer = OutputStream.make({
      write: (_stream, text) => lines.push(text),
      environment: { PRIVATE_KEY: "first-part\nsecond-part" }
    })
    observer.onStdout(Buffer.from("first-part\nsecond-part\n"))
    observer.close()
    expect(lines).toEqual(["[REDACTED]\n", "[REDACTED]\n"])
  })

  it("redacts a private key and an inspected string split over lines and chunks", () => {
    const secret = "ZqSynthetic7Secret4Value9"
    const pem = `-----BEGIN PRIVATE KEY-----\n${secret}${secret}\n${secret}\n-----END PRIVATE KEY-----\n`
    const text = `${pem}${inspect({ privateKey: `${secret}\n`.repeat(8) })}\ndone\n`
    const lines: Array<string> = []
    const observer = OutputStream.make({ write: (_stream, line) => lines.push(line) })
    for (let offset = 0; offset < text.length; offset += 7) {
      observer.onStdout(Buffer.from(text.slice(offset, offset + 7)))
    }
    observer.close()
    expect(lines.join("")).not.toContain(secret)
    expect(lines.join("")).toContain("[REDACTED]")
    expect(lines.at(-1)).toBe("done\n")
  })

  it("keeps a value opened by an overlong line held until it closes", () => {
    const secret = "ZqSynthetic7Secret4Value9"
    const lines: Array<string> = []
    const observer = OutputStream.make({ write: (_stream, line) => lines.push(line) })
    observer.onStdout(Buffer.from(`password: "${"a".repeat(33_000)}\n`))
    observer.onStdout(Buffer.from(`${secret}\n"\nafter\n`))
    observer.close()
    expect(lines.join("")).not.toContain(secret)
    expect(lines[0]).toBe("[overlong line omitted]\n")
    expect(lines.at(-1)).toBe("after\n")
  })

  it("withholds what an opener in the dropped middle of an overlong line swallows", () => {
    const secret = "ZqSynthetic7Secret4Value9"
    const lines: Array<string> = []
    const observer = OutputStream.make({ environment: {}, write: (_stream, line) => lines.push(line) })
    const text = `${"x".repeat(20_000)} password: { value: "${"a".repeat(20_000)}\n${secret}\n" }\n`
    for (let offset = 0; offset < text.length; offset += 4096) {
      observer.onStdout(Buffer.from(text.slice(offset, offset + 4096)))
    }
    observer.close()
    expect(lines.join("")).not.toContain(secret)
  })

  it("redacts a known value split across chunks", () => {
    const secret = "ZqSynthetic7Secret4Value9"
    const lines: Array<string> = []
    const observer = OutputStream.make({
      environment: { API_TOKEN: secret },
      write: (_stream, line) => lines.push(line)
    })
    observer.onStdout(Buffer.from(`value ${secret.slice(0, 10)}`))
    observer.onStdout(Buffer.from(`${secret.slice(10)} end\n`))
    observer.close()
    expect(lines).toEqual(["value [REDACTED] end\n"])
  })

  it("redacts diagnostic credential spellings in reporter text and live lines", () => {
    const secret = "ZqSynthetic7Secret4Value9"
    const redact = OutputStream.redactor({})
    expect(redact(`sshpass -p ${secret} ssh host`)).toBe("sshpass -p [REDACTED] ssh host")
    expect(redact(`Authorization: Token ${secret}`)).toBe("Authorization: [REDACTED]")
    const lines: Array<string> = []
    const observer = OutputStream.make({ environment: {}, write: (_stream, line) => lines.push(line) })
    observer.onStderr(Buffer.from(`sshpass -p ${secret} ssh host\nAuthorization: Token ${secret}\n`))
    observer.close()
    expect(lines).toEqual(["sshpass -p [REDACTED] ssh host\n", "Authorization: [REDACTED]\n"])
  })

  it("discards overlong unterminated lines and isolates observer errors", () => {
    const lines: Array<string> = []
    const observer = OutputStream.make({ write: (_stream, text) => lines.push(text) })
    observer.onStdout(Buffer.from("s".repeat(40 * 1024)))
    observer.onStdout(Buffer.from("secret\nnext\n"))
    observer.close()
    expect(lines).toEqual(["[overlong line omitted]\n", "next\n"])
    const broken = OutputStream.make({
      write: () => {
        throw new Error("terminal closed")
      }
    })
    expect(() => {
      broken.onStdout(Buffer.from("hello\n"))
      broken.close()
    }).not.toThrow()
  })
})

it("keeps chunks after the shared output bound for the close, and ignores chunks after close", () => {
  const lines: Array<string> = []
  const observer = OutputStream.make({
    maximumLines: 1,
    write: (_stream, text) => lines.push(text)
  })
  observer.onStdout(Buffer.from("first\nsecond\n"))
  observer.onStderr(Buffer.from("after limit\n"))
  observer.close()
  observer.onStdout(Buffer.from("after close\n"))
  observer.onStderr(Buffer.from("after close\n"))
  expect(lines).toEqual([
    "first\n",
    "… live output limit reached; captured task output is unchanged\n",
    "second\n",
    "after limit\n"
  ])
})
