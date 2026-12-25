import { Cli } from "incur"
import { readFileSync } from "node:fs"
import { expect, it } from "vitest"
import { makeCli } from "../src/Cli.ts"

it("the generator reference lists implemented resources", () => {
  const reference = readFileSync(new URL("../docs/reference/cli/README.md", import.meta.url), "utf8")
  const source = readFileSync(new URL("../src/cli/Generate.ts", import.meta.url), "utf8")
  const commands = reference.match(/generate ([a-z/]+)/)![1]!.split("/")
  for (const command of commands) expect(source).toContain(`.command("${command}",`)
})

it("the review and landing reference names only mounted commands", () => {
  const reference = readFileSync(new URL("../docs/reference/cli/README.md", import.meta.url), "utf8")
  const root = Cli.toCommands.get(makeCli() as never)!
  const mounted = (path: string) => {
    const words = path.split(" ")
    let tree = root
    for (const word of words.slice(0, -1)) {
      const group = tree.get(word)
      if (!group || !("_group" in group)) return false
      tree = group.commands
    }
    return tree.has(words.at(-1)!)
  }
  // Each span is a command group and its verbs: `change status/list/show`.
  const listed = reference.split("\n")
    .filter((line) => /^\| `(?:change|land|stack) /.test(line))
    .flatMap((line) => [...line.split("|")[1]!.matchAll(/`([^`]+)`/g)])
    .flatMap(([, span]) => {
      const words = span!.split(" ")
      return words.pop()!.split("/").map((verb) => [...words, verb].join(" "))
    })
  expect(listed).toEqual(expect.arrayContaining(["change diff", "land review", "land land", "stack status"]))
  expect(listed.filter((command) => !mounted(command))).toEqual([])
})
