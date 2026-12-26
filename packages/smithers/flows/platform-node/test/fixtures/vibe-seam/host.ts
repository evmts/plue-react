/**
 * Child host for `VibelangSeam.integration.test.ts`: loads `flow.vibe` with the
 * loader the parent chose, runs it on `NodeRuntime.layerHost`, and prints one
 * JSON line. It imports package roots only, so one file runs against this
 * workspace and against an installed release.
 */
import { Identity } from "@smthrs/crypto"
import { Action, Interpreter } from "@smthrs/flows"
import { NodeRuntime } from "@smthrs/platform-node"
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import * as References from "effect/References"
import { Checkout, label, layer, shout } from "./flow.vibe"

const [directory, executionId, payload] = process.argv.slice(2) as [string, string, string]

const registration = Interpreter.layer(Checkout).pipe(
  Layer.provideMerge(layer),
  Layer.provideMerge(Action.layerImplementations)
)
const host = NodeRuntime.layerHost({
  filename: `${directory}/engine.sqlite`,
  workspaceRoot: directory,
  owner: { hostId: "vibelang-seam" },
  signals: []
}, registration)

// The payload is whatever the parent sent: the flow's schema, not this cast, must refuse a wrong one.
const input = JSON.parse(payload) as Parameters<typeof Checkout.execute>[0]
const exit = await Effect.runPromiseExit(
  Checkout.execute(input, { executionId }).pipe(
    Effect.provide(host),
    Effect.scoped,
    Effect.provideService(References.MinimumLogLevel, "None")
  )
)
const field = (value: unknown, name: string): unknown =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>)[name] : undefined
const failure = Exit.isSuccess(exit) ? undefined : Cause.squash(exit.cause)
const outcome = Exit.isSuccess(exit) ? { value: exit.value } : {
  tag: field(failure, "_tag"),
  code: field(failure, "code"),
  sku: field(failure, "sku"),
  message: String(field(failure, "message"))
}
const callbacks = {
  label: Identity.functionIdentity(label).resumeDigest,
  shout: Identity.functionIdentity(shout).resumeDigest
}
process.stdout.write(`${JSON.stringify({ ...outcome, callbacks })}\n`)
