#!/usr/bin/env node
/**
 * Public process entry; bootstrap shared declaration identities before loading commands.
 * @since 1.0.0
 */

import * as Audience from "@smthrs/build-cli/Audience"
import * as Redaction from "@smthrs/journal/Redaction"
import * as Argv from "./cli/Argv.ts"
import { agentArguments, formattedLogArguments, legacyArguments } from "./cli/Compatibility.ts"
import { deferTypeScript, profileInvocation } from "./internal/Bootstrap.ts"
import * as Failure from "./internal/Failure.ts"
import * as NodeVersion from "./internal/NodeVersion.ts"
import { packageVersion } from "./Version.ts"

const start = async (): Promise<void> => {
  // Before any command loads: on an older Node a dependency fails at link time
  // and the failure report could only say that something went wrong.
  const unsupported = NodeVersion.refusal(process.versions.node, process.execPath)
  if (unsupported !== undefined) {
    process.stderr.write(`${unsupported}\n`)
    process.exitCode = 1
    return
  }
  const original = process.argv.slice(2)
  // `--version` alone prints the version in the manifest and a newline, which
  // is what the command tree prints for it. Answering here loads no command.
  if (original.length === 1 && original[0] === "--version") {
    process.stdout.write(`${packageVersion}\n`)
    return
  }
  // The hook module itself imports registerHooks. Load it only after the
  // version check, so older Node releases get the actionable refusal too.
  const { installEffectResolution } = await import("@smthrs/build-cli/effect-resolution")
  // What a project flow imports besides Effect and the flow core. Owning them
  // lets a CLI installed outside the project host a flow built on a pattern.
  const native = deferTypeScript(original)
  installEffectResolution({
    "@smthrs/agent": import.meta.url,
    "@smthrs/integrations": import.meta.url,
    "@smthrs/patterns": import.meta.url,
    "@smthrs/registry/Prompt/jsx-runtime": import.meta.url
  }, { deferTypeScript: native })
  const parsed = Argv.parse(original)
  let agentAlias = formattedLogArguments(parsed)
  try {
    agentAlias ??= Audience.fromArguments(original).audience === "agent" ? agentArguments(parsed) : undefined
  } catch { /* The selected entrypoint renders invalid presentation configuration. */ }
  const legacy = agentAlias === undefined ? legacyArguments(parsed) : undefined
  if (legacy !== undefined) {
    // Decision 0017 §9: an agent never decides an approval. The legacy tree opens the project store while it builds
    // its services, before `Launch.approve` and `Launch.deny` refuse a delegate themselves, so the inherited mark
    // (`Delegate.DELEGATE_ACT`, spelled here because this entry loads no Effect module yet) is read first.
    const decision = parsed.rest[0]
    if (process.env["SMITHERS_DELEGATE_ACT"] === "agent" && (decision === "approve" || decision === "deny")) {
      process.stderr.write(
        `person_only: smthrs approvals ${decision} needs a person. An agent can propose it; a person runs it from their own terminal.\n`
      )
      process.exitCode = 1
      return
    }
    installEffectResolution()
    process.argv.splice(2, process.argv.length - 2, ...legacy)
    await import("./cli/LegacyBin.ts")
  } else {
    const { main } = await import("./cli/Entry.ts")
    // The registry is lazy. For native requests that need it (such as help),
    // retain the original loading order before promoting the declaration compiler.
    if (native && !profileInvocation(original)) await import("./Cli.ts")
    installEffectResolution()
    await main({
      argv: agentAlias ?? original,
      env: process.env,
      stdout: process.stdout,
      stderr: process.stderr,
      on: (signal, listener) => {
        process.on(signal, listener)
      },
      removeListener: (signal, listener) => {
        process.removeListener(signal, listener)
      },
      setExitCode: (code) => {
        process.exitCode = code
      },
      waitForDisconnect: (signal) =>
        new Promise<void>((resolve) => {
          const finish = () => {
            process.stdin.removeListener("end", finish)
            process.stdin.removeListener("close", finish)
            signal.removeEventListener("abort", abort)
            resolve()
          }
          const abort = () => {
            process.stdin.destroy()
            finish()
          }
          if (signal.aborted) abort()
          else if (process.stdin.readableEnded || process.stdin.destroyed) finish()
          else {
            process.stdin.once("end", finish)
            process.stdin.once("close", finish)
            signal.addEventListener("abort", abort, { once: true })
          }
        })
    })
  }
}

void start().catch((cause: unknown) => {
  const text = Failure.commandReport(cause, Argv.parse(process.argv.slice(2)).verbose)
  process.stderr.write(`${String(Redaction.redactDiagnostic(text))}\n`)
  process.exitCode = 1
})
