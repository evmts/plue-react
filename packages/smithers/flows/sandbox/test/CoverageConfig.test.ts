import { expect, it } from "@effect/vitest"
import { Linter } from "eslint"
import { execFileSync } from "node:child_process"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"

it("resolves a separate coverage scratch directory in each coordinator process", () => {
  const config = new URL("../vitest.config.ts", import.meta.url).href
  const inspect = () =>
    JSON.parse(execFileSync(process.execPath, [
      "--input-type=module",
      "-e",
      `const {default: config} = await import(${JSON.stringify(config)});
     console.log(JSON.stringify({pid: process.pid, directory: config.test.coverage.reportsDirectory}));`
    ], { encoding: "utf8", timeout: 12_000 })) as { pid: number; directory: string }
  const first = inspect()
  const second = inspect()
  expect(first.pid).not.toBe(second.pid)
  expect(first.directory).not.toBe(second.directory)
  for (const result of [first, second]) {
    expect(dirname(result.directory)).toBe(tmpdir())
    expect(basename(result.directory)).toMatch(
      /^flows-sandbox-coverage-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
    )
  }
  expect(join(first.directory, ".tmp")).not.toBe(join(second.directory, ".tmp"))
})

it("refuses provider environment reads outside default parameters", { timeout: 12_000 }, async () => {
  // Only the scratch directory assertion above needs distinct coordinator processes.
  const config = new URL("../eslint.config.js", import.meta.url).href
  const { default: configs }: { readonly default: ReadonlyArray<Linter.Config> } = await import(config)
  const rules = configs.findLast((entry) => entry.rules?.["no-restricted-syntax"])!.rules!
  const linter = new Linter()
  const result = [
    "const env = process.env;",
    "consume(globalThis.process.env);",
    "const env = globalThis.process?.env;",
    "consume(options.hostEnvironment);"
  ].map((source) => linter.verify(source, { rules }).map((message) => message.ruleId))
  expect(result).toEqual([
    ["no-restricted-syntax"],
    ["no-restricted-syntax"],
    ["no-restricted-syntax"],
    []
  ])
})
