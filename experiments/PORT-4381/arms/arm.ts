/** What the benchmark and the tests ask of every arm: the HTTP surface `apps/debugger` serves today. */
import { FlowInvoker, FsError } from "@smthrs/fs"
import { Effect } from "effect"

export interface Arm {
  readonly fetch: (request: Request) => Promise<Response>
  readonly close: () => Promise<void>
}

/** Options every arm gets. `project` bounds the files an imported helper may live in. */
export interface ArmOptions {
  readonly root: string
  readonly project?: string | undefined
  readonly indexFile?: string | undefined
}

/**
 * Answers with the constant a flow's own module put in its success schema.
 *
 * `@smthrs/fs` hands the host a flow's name and schemas, not its body, and the host runs it. Every generated flow
 * therefore computes a constant from its own text and its helper's and declares it as the only valid answer. The
 * reply proves which version of both files the arm loaded, the same way for every arm.
 */
export const invoker = FlowInvoker.make({
  invoke: ({ flow }) =>
    Effect.try({
      try: () => ({ said: (flow.output as unknown as { fields: { said: { literal: string } } }).fields.said.literal }),
      catch: () =>
        new FsError.FsError({ code: "invocation_unavailable", method: "invoker", description: "Not a generated flow" })
    })
})
