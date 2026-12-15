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
const run = async () => {
  const { own } = await import(at(checkout ? "Restart.ts" : "Restart.js"))
  const environment = await own(process)
  if (process.argv[2] === "worktree" || process.argv[2] === "sandbox") {
    if (checkout) await import("vibelang/register")
    const { runWorkspaceCommand } = await import(at(checkout ? "../worktree/Command.vibe" : "../worktree/Command.js"))
    return await runWorkspaceCommand(process.argv.slice(2), process.cwd(), environment)
  }
  const args = process.argv.slice(2)
  if (args.length === 1 && args[0] === "--help") {
    process.stdout.write(`Local tools
  bench               Compare the last three commits
  status, report      Inspect a saved benchmark by ID
  stop, resume        Control a saved benchmark by ID
  compare             Print a comparison workflow (optional --whatsabi)
  check               Run the workspace graph locally or on configured workers
  predict             Train, evaluate and inspect local Predictive CI models
  worktree, sandbox   Manage isolated local workspaces
  mcp                 Start a read-only code mode server on stdio

`)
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
  if (process.argv[2] === "mcp") {
    const { serve } = await import(at(checkout ? "../mcp/Server.vibe" : "../mcp/Server.js"))
    return await serve(process.argv.slice(3), process.cwd(), process.argv[1], {
      state: environment.XDG_STATE_HOME,
      strict: environment.SMITHERS_CI_REQUIRE_JAIL === "1"
    })
  }
  const { main } = await import(at(checkout ? "main.vibe" : "main.js"))
  const { listenTo } = await import(at(checkout ? "Signals.ts" : "Signals.js"))
  return await main(args, process.cwd(), environment, listenTo(process))
}
process.exitCode = await run().catch((cause) => {
  const reason = cause instanceof Error ? cause.message : String(cause)
  process.stderr.write(`smithers-ci: could not run: ${reason.replace(/\s+/g, " ").trim()}\n`)
  return 4
})
