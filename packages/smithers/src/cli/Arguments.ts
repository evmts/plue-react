/**
 * Public spelling aliases shared by target and durable command invocations.
 * @since 1.0.0
 */

import * as Argv from "./Argv.ts"

const targets = new Set([
  "build",
  "test",
  "bench",
  "lint",
  "docs",
  "review",
  "ci",
  "run",
  "target",
  "targets",
  "query",
  "nix",
  "graph",
  "owners",
  "install",
  "git-hooks",
  "gitHooks",
  "show",
  "affected",
  "watch",
  "explain",
  "cache",
  "clean",
  "info"
])
const valued = new Set(["--workspace", "-w", "--ui", "--filter", "--fields"])
const switches = new Set([
  "--help",
  "-h",
  "--schema",
  "--llms",
  "--no-color"
])

/**
 * `flow start <flow> --ui` monitors the run it starts. The bare flag, written
 * after the flow, selects the one settlement watch that already feeds
 * RunProgress, locally and against `--remote`. `--ui plain`, `--ui tty`,
 * `--ui=...`, a `--ui` that is another option's value, every other command and
 * every word after `--` are returned unchanged. `cli` supplies the command's
 * declared arities, so an option value is never read as the flag.
 * @category parsing
 * @since 1.0.0
 */
export const monitorArguments = (args: ReadonlyArray<string>, cli: object): ReadonlyArray<string> => {
  const at = args.indexOf("--ui")
  if (at === -1 || at !== args.lastIndexOf("--ui")) return args
  const next = args[at + 1]
  if (next !== undefined && (!next.startsWith("-") || next === "--")) return args
  const parsed = Argv.parse(args.slice(0, at + 1), cli)
  const [group, verb, flow] = Argv.words(parsed)
  if (group !== "flow" || verb !== "start" || flow === undefined || parsed.options.get("--ui") !== true) return args
  const rest = [...args.slice(0, at), ...args.slice(at + 1)]
  if (!Argv.parse(rest, cli).options.has("--wait")) rest.splice(at, 0, "--wait")
  return rest
}

/**
 * Accept --root for target commands while preserving the published --workspace schema.
 * Durable commands keep --root unchanged, and arguments after -- are never rewritten.
 * @category parsing
 * @since 1.0.0
 */
export const normalizeArguments = (args: ReadonlyArray<string>): Array<string> => {
  const parsed = Argv.parse(args)
  const rest = parsed.rest
  let offset = 0
  while (offset < rest.length && rest[offset]!.startsWith("-")) {
    const flag = rest[offset]!
    if (switches.has(flag) || [...valued].some((value) => flag.startsWith(`${value}=`))) offset++
    else if (valued.has(flag)) offset += 2
    else return [...args]
  }
  const index = parsed.restIndices[offset] ?? args.length
  const command = args[index]
  if (command === undefined) return [...args]
  // `smthrs .` opens the checkout in the app (commands/Open.ts).
  if (command === ".") return normalizeArguments([...args.slice(0, index), "open", ".", ...args.slice(index + 1)])
  const bare = command.startsWith("//") || command.startsWith(":")
  const generator = command === "generate" && ["ci", "package"].includes(args[index + 1] ?? "")
  const stepCache = command === "cache" && rest[offset + 1] === "steps"
  if (!bare && (!targets.has(command) || stepCache) && !generator) {
    // Connection flags belong to the leaf command in Incur. Legacy callers
    // put them before the command; move that prefix after the command's
    // arguments, retaining the literal tail behind `--` untouched.
    const separator = args.indexOf("--", index)
    const end = separator < 0 ? args.length : separator
    return [...args.slice(index, end), ...args.slice(0, index), ...args.slice(end)]
  }
  const depth = generator || command === "show" || command === "cache" || command === "nix" ? 2 : 1
  const commandPath = bare ? ["target", command] : args.slice(index, index + depth)
  const roots = new Set(parsed.rootIndices)
  const normalized = args.map((argument, position) => {
    if (!roots.has(position)) return argument
    return argument === "--root" ? "--workspace" : `--workspace=${argument.slice(7)}`
  })
  const options = [...normalized.slice(0, index), ...normalized.slice(index + (bare ? 1 : depth))]
  return [...commandPath, ...options]
}
