/**
 * Command-line adapter for local Smithers views.
 *
 * @since 1.0.0
 */

import { workspace } from "./Workspace.ts"

const help = `smithers-ci worktree create NAME [--from REF]
smithers-ci worktree list
smithers-ci worktree export NAME --out PATCH
smithers-ci worktree remove NAME
smithers-ci worktree cleanup --dry-run
smithers-ci sandbox start NAME --local [--workers N]
smithers-ci sandbox exec NAME -- COMMAND [ARGS...]
smithers-ci sandbox stop NAME`

/**
 * The CLI calls this after restart. Never forward the user's environment to
 * Git, a script or an isolated process.
 *
 * @category commands
 * @since 1.0.0
 */
export const runWorkspaceCommand = async (
  argv: ReadonlyArray<string>,
  cwd: string,
  _environment: Readonly<Record<string, string | undefined>>
): Promise<number> => {
  const [kind, verb, name, ...args] = argv
  const write = (text: string) => process.stdout.write(text + "\n")
  try {
    if (verb === "--help" || !verb) {
      write(help)
      return 0
    }
    const local = workspace(cwd)
    if (
      kind === "worktree" && (verb === "list" && !name || verb === "cleanup" && name === "--dry-run" && !args.length)
    ) {
      const views = local.list().filter((view) => verb === "list" || view.removable)
      write(JSON.stringify(views, null, 2))
      return 0
    }
    if (!name) throw new Error(help)
    if (kind === "worktree") {
      if (verb === "create" && (!args.length || args.length === 2 && args[0] === "--from")) {
        write(JSON.stringify(local.create(name, args[1] ?? "HEAD"), null, 2))
      } else if (verb === "export" && args.length === 2 && args[0] === "--out" && args[1]) {
        const result = local.exportPatch(name, args[1])
        write(
          `Verified working tree patch at ${result.output} against ${result.base}. Excludes ${result.ignoredFiles} ignored files and staged-only changes.`
        )
      } else if (verb === "remove" && !args.length) {
        local.remove(name)
        write(`Removed ${name}.`)
      } else {
        throw new Error(help)
      }
    } else if (
      kind === "sandbox" && verb === "start" && args[0] === "--local" &&
      (args.length === 1 || args.length === 3 && args[1] === "--workers")
    ) {
      local.start(name, Number(args[2] ?? "1"))
      write(`${name} ready · local · network off`)
    } else if (kind === "sandbox" && verb === "exec" && args[0] === "--") {
      return local.exec(name, args.slice(1))
    } else if (kind === "sandbox" && verb === "stop" && !args.length) {
      local.stop(name)
      write(`${name} stopped · edits kept`)
    } else {
      throw new Error(help)
    }
    return 0
  } catch (cause) {
    process.stderr.write(`smithers-ci: ${cause instanceof Error ? cause.message : "Workspace operation failed"}\n`)
    return 2
  }
}
