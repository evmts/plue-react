import * as Result from "effect/Result"
import { describe, expect, it } from "vitest"
import type { Ci, Job, Step } from "../src/contract/Inventory.vibe"
import type { GeneratedFile } from "../src/contract/Parts.vibe"
import { renderFiles, workspacePath } from "../src/generate/Render.ts"
import { planSteps } from "../src/generate/Steps.vibe"

const step = (id: string, command: string, extra: Partial<Step> = {}): Step => ({
  id,
  command,
  cwd: "",
  env: {},
  secrets: [],
  ...extra
})

const job = (id: string, steps: ReadonlyArray<Step>): Job => ({
  id,
  source: "github-actions",
  file: ".github/workflows/ci.yml",
  name: id,
  needs: [],
  triggers: ["push"],
  matrix: [],
  steps,
  unsupported: []
})

const render = (jobs: ReadonlyArray<Job>): Result.Result<ReadonlyArray<GeneratedFile>, unknown> => {
  const inventory = {
    version: 1,
    repository: "example/repo",
    commit: "0000000000000000000000000000000000000003",
    toolchains: [],
    jobs
  } as unknown as Ci
  return Result.flatMap(
    planSteps(inventory, true),
    (plan) => renderFiles(inventory, plan, undefined, () => planSteps(inventory, false))
  )
}

const workspace = (jobs: ReadonlyArray<Job>): string => {
  const rendered = render(jobs)
  if (rendered._tag !== "Success") throw new Error("expected the files")
  return rendered.success.find((file) => file.path === workspacePath)?.content ?? ""
}

/** The factored blocks as text, and each target's `shell` as written. */
const factored = (
  source: string
): { readonly blocks: ReadonlyArray<string>; readonly shells: ReadonlyArray<string> } => ({
  blocks: [...source.matchAll(/^const _s\d+ = (.*)$/gm)].map((match) => JSON.parse(match[1] as string) as string),
  shells: [...source.matchAll(/^ {2}shell: (.*),$/gm)].map((match) => match[1] as string)
})

/** The script a `shell` stands for. */
const evaluated = (shell: string, blocks: ReadonlyArray<string>): string =>
  (shell.startsWith("[") ? shell.slice(1, -".join(\"\")".length - 1) : shell).split(/, (?=_s\d|")/)
    .map((part) => part.startsWith("_s") ? blocks[Number(part.slice(2))] as string : JSON.parse(part) as string)
    .join("")

const long = (name: string): string => `echo ${name}-${name.repeat(80)}`

// Inputs that fit no declaration file: every target is rendered a second time, for the whole repository.
const tooWide = Array.from({ length: 4000 }, (_, index) => `packages/${"p".repeat(300)}-${index}/**`)

describe("scripts that share lines", () => {
  it("factors the longest block first, then single long lines, and leaves the rest in place", () => {
    const block = [long("a"), long("b"), long("c"), long("d")].join("\n")
    const alone = `echo ${"z".repeat(400)}`
    const commands = [
      `one\n${block}\ntwo\n${alone}\nthree`,
      `zero\n${block}\n${long("e")}\n${alone}\nfour`,
      // Ends inside the block: its last line has no line feed, so it is another line.
      `five\n${block}`,
      // Meets the block at its second line, and says nothing twice.
      `six\n\n${long("b")}\n${long("c")}\nseven\n`
    ]
    const { blocks, shells } = factored(workspace([job("a", commands.map((text, at) => step(`a:${at + 1}`, text)))]))
    expect(blocks).toEqual([`${[long("a"), long("b"), long("c")].join("\n")}\n`, `${alone}\n`])
    expect(shells.map((shell) => shell.match(/_s\d+/g))).toEqual([["_s0", "_s1"], ["_s0", "_s1"], ["_s0"], null])
    expect(shells.map((shell) => evaluated(shell, blocks))).toEqual(commands.map((text) => `bash -e -c '${text}'`))
  })

  it("never counts overlapping occurrences of one block as separate", () => {
    const commands = [Array.from({ length: 9 }, () => long("r")).join("\n"), `x\n${long("r")}\ny`]
    const { blocks, shells } = factored(workspace([job("a", commands.map((text, at) => step(`a:${at + 1}`, text)))]))
    expect(blocks).toEqual([`${long("r")}\n`.repeat(3)])
    expect(shells.map((shell) => evaluated(shell, blocks))).toEqual(commands.map((text) => `bash -e -c '${text}'`))
  })

  it("preserves factored scripts when widening removes the declared inputs", () => {
    const block = [long("a"), long("b"), long("c")].join("\n")
    const steps = [0, 1, 2].map((at) =>
      step(`a:1:${at}`, `echo ${at}\n${block}\necho end`, { inputs: tooWide, from: "a:1" })
    )
    const source = workspace([job("a", steps)])
    expect(source).toContain("data: [repository]")
    const { blocks, shells } = factored(source)
    expect(blocks).toHaveLength(1)
    expect(shells.map((shell) => evaluated(shell, blocks))).toEqual(steps.map((s) => `bash -e -c '${s.command}'`))
  })

  it("keeps distinct suffixes when there are too many triples to encode as safe integers", () => {
    // Three base-62 digits per line leave room in the 1 MiB file even though 208100 cubed exceeds 2^53.
    const digits = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ"
    const digit = (index: number): string => digits.charAt(Math.floor(index) % digits.length)
    const lines = Array.from(
      { length: 208100 },
      (_, i) => digit(i / digits.length ** 2) + digit(i / digits.length) + digit(i)
    ).join("\n")
    const start = `${long("a")}\n${long("b")}`
    const commands = [`${lines}\n${start}\n${long("c")}\n`, `other\n${start}\n${long("d")}\n`]
    const { blocks, shells } = factored(workspace([job("a", commands.map((text, at) => step(`a:${at + 1}`, text)))]))
    expect(blocks).toEqual([])
    expect(shells.map((shell) => evaluated(shell, blocks))).toEqual(commands.map((text) => `bash -e -c '${text}'`))
  })

  it("factors the wider plan's own scripts when they are not the narrow plan's", () => {
    const block = [long("a"), long("b"), long("c")].join("\n")
    // Held to their inputs, equal steps of two jobs are one target. Each job has a target of its own otherwise.
    const jobs = ["a", "b"].map((id) => job(id, [step(`${id}:1`, `echo same\n${block}`, { inputs: tooWide })]))
    const { blocks, shells } = factored(workspace(jobs))
    expect(shells).toHaveLength(2)
    expect(blocks).toHaveLength(1)
    expect(shells.map((shell) => evaluated(shell, blocks))).toEqual(
      ["a", "b"].map(() => `bash -e -c 'echo same\n${block}'`)
    )
  })
})

describe("the size of the one file", () => {
  it("counts bytes and not characters", () => {
    // Under the limit in UTF-16 units, one text is over it in UTF-8 and the other is not.
    expect(render([job("a", [step("a:1", `echo ${"é".repeat(600 * 1024)}`)])])._tag).toBe("Failure")
    expect(render([job("a", [step("a:1", `echo ${"e".repeat(600 * 1024)}`)])])._tag).toBe("Success")
  })
})
