/** Today: scan once, build one CLI, serve it. The same calls as `apps/debugger/src/Catalog.ts`, on the shipped code. */
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem"
import * as NodePath from "@effect/platform-node/NodePath"
import { FileRouter, FlowInvoker, Incur } from "@smthrs/fs"
import { Effect, Layer } from "effect"
import { type Arm, type ArmOptions, invoker } from "./arm.ts"

export const open = async ({ root }: ArmOptions): Promise<Arm> => {
  const cli = await Effect.runPromise(
    Effect.gen(function*() {
      const { routes } = yield* FileRouter.scan({ root })
      return yield* Incur.createCli("flows", routes)
    }).pipe(
      Effect.provide(Layer.succeed(FlowInvoker.FlowInvoker, invoker)),
      Effect.provide(Layer.merge(NodeFileSystem.layer, NodePath.layer))
    )
  )
  return { fetch: async (request) => cli.fetch(request), close: () => cli.close() }
}
