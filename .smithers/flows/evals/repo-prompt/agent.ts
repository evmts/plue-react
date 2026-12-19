import * as NodeCrypto from "@effect/platform-node/NodeCrypto"
import { FlowEngine } from "@smthrs/engine"
import { Action, Flow, Interpreter } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { Effect, Layer, Schema } from "effect"
import { execFile } from "node:child_process"

import { Scores } from "./suite.ts"

const payload = {
  model: Schema.String,
  system: Schema.String,
  message: Schema.String,
  role: Schema.Literals(["answer", "judge"])
}
const judgeSchema = JSON.stringify(Schema.toJsonSchemaDocument(Scores).schema)
const Ask = Action.make("evals/repo-prompt/ask", { payload, success: Schema.String, error: Schema.String })

// Run the visitor's actual CLI in a new session per turn. Neither role needs
// filesystem, network tools, plugins, or prior conversations to read a snapshot.
const layer = Ask.toLayer(({ model, system, message, role }) =>
  Effect.tryPromise({
    try: (signal) =>
      new Promise<string>((resolve, reject) => {
        const judge = role === "judge"
        const child = execFile(
          "claude",
          [
            "-p",
            "--safe-mode",
            "--strict-mcp-config",
            "--tools",
            "",
            "--no-session-persistence",
            "--model",
            model,
            "--effort",
            judge ? "medium" : "low",
            "--system-prompt",
            system,
            "--output-format",
            "json",
            ...(judge ? ["--json-schema", judgeSchema] : [])
          ],
          { signal, timeout: 120_000 },
          (error, stdout) => {
            if (error) return reject(new Error("Claude Code failed: " + (error.code ?? error.signal)))
            try {
              const reply = JSON.parse(stdout)
              const value = judge ? JSON.stringify(reply.structured_output) : reply.result
              if (reply.is_error || typeof value !== "string" || !value.trim()) throw new Error("Invalid agent reply")
              resolve(value.trim())
            } catch (cause) {
              reject(cause)
            }
          }
        )
        child.stdin?.on("error", reject)
        child.stdin?.end(message)
      }),
    catch: (error) => String(error)
  })
)

// Internal test harness only. Do not expose a generic agent invocation in the project catalog.
const flow = Flow.make("evals/repo-prompt", {
  description: "One isolated answer or critique for the homepage prompt eval.",
  capabilities: ["proc:spawn:claude *", "model:call:*"],
  modelInvocable: false,
  payload,
  success: Schema.String,
  error: Schema.String,
  body: Node.capture({ action: Ask.name }, (input) => Ask.call(input))
})

const runtime = Interpreter.layerWithImplementations(flow, layer).pipe(
  Layer.provideMerge(FlowEngine.layerMemory),
  Layer.provideMerge(NodeCrypto.layer)
)

export const ask = (model: string, system: string, message: string, role: "judge" | "answer" = "answer") =>
  Effect.runPromise(
    flow.execute({ model, system, message, role }, { executionId: crypto.randomUUID() })
      .pipe(Effect.provide(runtime))
  )
