/**
 * Local project preflight shared by the command registry and process entry.
 * @since 1.0.0
 */

import { Cli, z } from "incur"
import { existsSync } from "node:fs"
import { Refused } from "../CliError.ts"
import { targetsInstall } from "./backend/Destination.ts"
import * as Project from "../Project.ts"
import * as Presentation from "../cli/Presentation.ts"

/**
 * The flow name shared by show, plan and start.
 * @private
 * @since 1.0.0
 */
export const flowArgs = z.object({ flow: z.string().min(1).describe("Discovered flow name") })

/**
 * The same command identity and schema at both entry points.
 * @private
 * @since 1.0.0
 */
export const start = {
  description: "Plan, approve, and start one flow; optionally detach after durable admission",
  mcp: false as const,
  args: flowArgs
}

/**
 * Resolve the project once and report a missing local flow directory and state store.
 * @private
 * @since 1.0.0
 */
export const missingProject = (explicit: string | undefined, cwd: string) => {
  const root = Project.root(explicit, cwd)
  if (existsSync(Project.flowsDirectory(root)) || existsSync(Project.stateDirectory(root))) return undefined
  return new Refused({ fault: "user", code: "no_flows", message: `No flows found in ${root}` })
}

/**
 * Only a bare local invocation has a conclusive answer before the full
 * registry parses connection options and validates host configuration.
 * Never launch from this projection. Preserve the usual error envelope.
 * @private
 * @since 1.0.0
 */
export const earlyRefusal = (
  argv: ReadonlyArray<string>,
  environment: Record<string, string | undefined>,
  cwd: string
) => {
  const [group, command, flow, flag] = argv
  if (
    group !== "flow" || command !== "start" || !flow || flow.startsWith("-") ||
    !(argv.length === 3 || (argv.length === 4 && flag === "--json")) ||
    environment["SMITHERS_REMOTE"] !== undefined || environment["SMITHERS_MCP_CONFIG"] !== undefined
  ) return undefined
  const refusal = missingProject(undefined, cwd)
  if (!refusal) return undefined
  try {
    if (targetsInstall({ args: { flow }, options: {} }, { environment })) return undefined
  } catch {
    // Let normal dispatch diagnose an unreadable or malformed saved configuration.
    return undefined
  }
  return Cli.create("flow").command("start", {
    ...start,
    run: (c) => Presentation.guard(c, () => Promise.reject(refusal))
  })
}
