/** The bare `flow start <flow> --ui` shortcut, read through the real command tree. */
import { Cli, Parser } from "incur"
import { describe, expect, it } from "vitest"
import { makeCli } from "../src/Cli.ts"
import { monitorArguments, normalizeArguments } from "../src/cli/Arguments.ts"
import * as Argv from "../src/cli/Argv.ts"

const cli = makeCli()
const remote = "https://plane.invalid"

describe("flow start --ui", () => {
  it("lowers the trailing bare flag to --wait, locally and against a remote", () => {
    expect(monitorArguments(["flow", "start", "hello", "--ui"], cli)).toEqual(["flow", "start", "hello", "--wait"])
    expect(monitorArguments(["flow", "start", "hello", "--remote", remote, "--data", "{}", "--ui"], cli))
      .toEqual(["flow", "start", "hello", "--remote", remote, "--data", "{}", "--wait"])
    // Globals written before the command are moved behind it only afterwards.
    expect(normalizeArguments(monitorArguments(["--root", "/p", "flow", "start", "hello", "--ui"], cli)))
      .toEqual(["flow", "start", "hello", "--wait", "--root", "/p"])
  })

  it("supports remote options on either side and leaves ordinary invocations untouched", () => {
    const ordinary = ["flow", "start", "hello"]
    expect(monitorArguments(ordinary, cli)).toBe(ordinary)
    expect(monitorArguments([...ordinary, "--ui", "--remote", remote], cli))
      .toEqual([...ordinary, "--wait", "--remote", remote])
    expect(monitorArguments([...ordinary, "--ui", "--wait"], cli)).toEqual([...ordinary, "--wait"])
  })

  it("starts once with the declared wait option and never repeats it", () => {
    const lowered = monitorArguments(["flow", "start", "hello", "--wait", "--ui"], cli)
    expect(lowered).toEqual(["flow", "start", "hello", "--wait"])
    const flow = Cli.toCommands.get(cli as never)!.get("flow")!
    const start = "_group" in flow ? flow.commands.get("start") : undefined
    if (start === undefined || !("options" in start) || start.options === undefined) {
      throw new Error("flow start declares no options")
    }
    const words = Argv.parse(monitorArguments(["flow", "start", "hello", "--ui"], cli), cli).incurArgv
    expect(words).toEqual(["flow", "start", "hello", "--wait"])
    const alias: Record<string, string> = {}
    for (const [key, value] of Object.entries(start.alias ?? {})) {
      if (value !== undefined) alias[key] = value
    }
    expect(Parser.parse(words.slice(3), { options: start.options, alias }).options)
      .toMatchObject({ wait: true })
  })

  it.each([
    [["flow", "start", "hello", "--ui", "plain"]],
    [["flow", "start", "hello", "--ui", "tty"]],
    [["flow", "start", "hello", "--ui=tty"]],
    [["flow", "start", "hello", "--ui="]],
    [["flow", "start", "--ui", "hello"]],
    // A value of another option, a literal tail, and a flag ahead of the separator.
    [["flow", "start", "hello", "--data", "--ui"]],
    [["flow", "start", "hello", "--remote", "--ui"]],
    [["flow", "start", "hello", "--", "--ui"]],
    [["flow", "start", "hello", "--ui", "--"]],
    [["flow", "start", "hello", "--ui", "tty", "--ui"]],
    // No flow, another verb, another command, the legacy alias, nothing.
    [["flow", "start", "--ui"]],
    [["flow", "plan", "hello", "--ui"]],
    [["runs", "show", "run-1", "--ui"]],
    [["up", "hello", "--ui"]],
    [["--ui"]],
    [[]]
  ])("leaves %j exactly as written", (args) => {
    expect(monitorArguments(args, cli)).toEqual(args)
  })
})
