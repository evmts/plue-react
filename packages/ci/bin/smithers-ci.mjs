#!/usr/bin/env node
// The `smithers-ci` executable. In a checkout it runs the VibeLang source
// through vibelang/register; a published install has no source and runs the
// built JavaScript. It runs in the repository that holds the working directory,
// and stops for SIGINT and SIGTERM: its steps end and its temporary copies are
// removed.
//
// A step of a replay can read what every process of this user was started with,
// so the program first starts again with a short environment. The variables it
// was started with come back in memory, for the parts that read a token.
//
// It always ends with one of its own exit codes and a line: `main` answers for
// the program once it runs, and what keeps it from running, such as an install
// with a file missing, is said here.
import { existsSync } from "node:fs"

const checkout = existsSync(new URL("../src/cli/main.vibe", import.meta.url))
const at = (file) => new URL(checkout ? `../src/cli/${file}` : `../dist/esm/cli/${file}`, import.meta.url).href
// These commands have no Effect CLI help page. Resolve help before opening a
// workspace, starting a benchmark or attaching the stdio server.
const localHelp = new Map([
  ["bench", "bench [replay flags]\nsmithers-ci bench --background [--commits 1..100] [--json]\nBoth default to 3 commits. See smithers-ci replay --help for foreground flags."],
  ["status", "status ID [--json]"],
  ["report", "report ID [--json]\nsmithers-ci report list [--json]"],
  ["stop", "stop ID [--json]"],
  ["resume", "resume ID [--json]"],
  ["compare", "compare [--whatsabi]"],
  ["mcp", "mcp [--allow-run]"]
])
const run = async () => {
  const { own } = await import(at(checkout ? "Restart.ts" : "Restart.js"))
  const environment = await own(process)
  const args = process.argv.slice(2)
  const isHelp = (arg) => arg === "--help" || arg === "-h"
  // Flags after `--` belong to the program launched by sandbox exec.
  const end = args.indexOf("--")
  if (args.slice(1, end === -1 ? undefined : end).some(isHelp)) {
    const help = localHelp.get(args[0])
    if (help !== undefined) {
      process.stdout.write(`smithers-ci ${help}\n`)
      return 0
    }
    if (["check", "predict", "worktree", "sandbox"].includes(args[0])) args.splice(1, args.length, "--help")
  }
  if (args[0] === "worktree" || args[0] === "sandbox") {
    if (checkout) await import("vibelang/register")
    const { runWorkspaceCommand } = await import(at(checkout ? "../worktree/Command.vibe" : "../worktree/Command.js"))
    return await runWorkspaceCommand(args, process.cwd(), environment)
  }
  if (["status", "report", "resume", "stop"].includes(args[0]) || (args[0] === "bench" && args.includes("--background"))) {
    const { runSaved } = await import(at(checkout ? "Saved.ts" : "Saved.js"))
    return await runSaved(args, process.cwd(), environment)
  }
  if (checkout) await import("vibelang/register")
  if (args[0] === "compare") {
    const { compare } = await import(at(checkout ? "../live/Compare.vibe" : "../live/Compare.js"))
    return await compare(args.slice(1))
  }
  if (args[0] === "check") {
    const { check } = await import(at(checkout ? "../live/Check.vibe" : "../live/Check.js"))
    return await check(args.slice(1), process.cwd(), environment)
  }
  if (args[0] === "predict") {
    const { predict } = await import(at(checkout ? "../predictive/Cli.vibe" : "../predictive/Cli.js"))
    return await predict(args.slice(1), process.cwd(), environment)
  }
  if (args[0] === "bench") {
    args[0] = "replay"
    if (!args.some((arg) => arg === "--commits" || arg.startsWith("--commits="))) args.push("--commits", "3")
  }
  if (args[0] === "mcp") {
    const { serve } = await import(at(checkout ? "../mcp/Server.vibe" : "../mcp/Server.js"))
    return await serve(args.slice(1), process.cwd(), process.argv[1], {
      state: environment.XDG_STATE_HOME,
      strict: environment.SMITHERS_CI_REQUIRE_JAIL === "1"
    })
  }
  const { main } = await import(at(checkout ? "main.vibe" : "main.js"))
  const { listenTo } = await import(at(checkout ? "Signals.ts" : "Signals.js"))
  const code = await main(args, process.cwd(), environment, listenTo(process))
  // A rejected environment must only write the usage error to stderr.
  if (code === 0 && args.length === 1 && isHelp(args[0])) {
    process.stdout.write(`\nLocal tools
  bench               Compare three commits here or with --background
  status, report      Inspect a saved benchmark by ID
  stop, resume        Control a saved benchmark by ID
  compare             Print a comparison workflow (optional --whatsabi)
  check               Run the workspace graph locally or on configured workers
  predict             Train, evaluate and inspect local Predictive CI models
  worktree, sandbox   Manage isolated local workspaces
  mcp                 Start a read-only code mode server on stdio
`)
  }
  return code
}
process.exitCode = await run().catch((cause) => {
  const reason = cause instanceof Error ? cause.message : String(cause)
  process.stderr.write(`smithers-ci: could not run: ${reason.replace(/\s+/g, " ").trim()}\n`)
  return 4
})
