/** Advanced Setup is a local, human-invoked flow. Only labels and safe change summaries enter its journal. */
import { Action, Flow } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { Effect, Schema } from "effect"
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { homedir } from "node:os"
import { dirname, isAbsolute, join } from "node:path"
import { runSetup } from "./setup.mjs"

const payload = Schema.Struct({
  mode: Schema.optional(Schema.Literals(["preview", "apply", "verify", "undo"])),
  targets: Schema.optional(Schema.Array(Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/)))),
  hooks: Schema.optional(Schema.Boolean)
})
const success = Schema.Array(Schema.Struct({
  target: Schema.String,
  status: Schema.String,
  changes: Schema.Array(Schema.String),
  detail: Schema.String
}))
const implementationVersion = "advanced-setup/v1"
const Setup = Action.make("advanced-setup/configure", {
  implementationVersion,
  payload,
  success,
  error: Schema.String,
  nondeterministic: true
})

/** Resolve the installed CLI's own skill at execution time. Never accept file paths or shell text as flow input. */
export const layer = Setup.toLayer(
  (request) =>
    Effect.try({
      try: () => {
        const home = homedir()
        const accountsDir = process.env.SMITHERS_ACCOUNTS_DIR || join(home, ".smithers", "accounts")
        if (!isAbsolute(accountsDir)) throw new Error()
        const cli = dirname(createRequire(import.meta.url).resolve("@smthrs/cli/package.json"))
        const skill = readFileSync(join(cli, "skills/smithers/SKILL.md"), "utf8")
        return runSetup({
          mode: request.mode ?? "preview",
          targets: [...new Set(request.targets)],
          hooks: request.hooks ?? false
        }, { home, accountsDir, path: process.env.PATH ?? "", skill })
      },
      catch: () => "Check the installed Smithers skill, home permissions and absolute SMITHERS_ACCOUNTS_DIR."
    }),
  { implementationVersion }
)

export default Flow.make("advanced-setup", {
  description:
    "Advanced Setup (optional). Preview, install, verify or undo Smithers skills and hooks for selected local Claude Code and Codex profiles.",
  modelInvocable: false,
  capabilities: ["fs:read:**", "fs:write:**", "proc:spawn:/bin/sh -c echo *"],
  effects: { reads: ["**"], writes: ["**"], mode: "expected", onConflict: "serialize", tier: "irreversible" },
  payload,
  success,
  error: Schema.String,
  body: Node.capture({ implementationVersion }, (request) => Setup.call(request))
})
