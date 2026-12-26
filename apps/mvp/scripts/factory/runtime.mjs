import { readFileSync } from "node:fs"
import { join } from "node:path"
import { Effect, Layer, References } from "effect"
import { digest } from "./repository.mjs"

const source = ["recipe.ts", "flow.ts"].map((file) =>
  readFileSync(new URL("../../../../.smithers/flows/factory/" + file, import.meta.url))
)
const libraries = ["flow", "flows", "plan", "platform-node", "targets", "build-cli", "app-core"]
const versions = libraries.map((name) =>
  readFileSync(new URL(import.meta.resolve("@smthrs/" + name + "/package.json")))
)
export const implementation = digest(
  Buffer.concat([
    ...source,
    ...versions,
    readFileSync(new URL("./repository.mjs", import.meta.url)),
    readFileSync(import.meta.filename)
  ])
)

export async function execute(repo, fn) {
  // Opening the store needs the implementation digest, but only a build needs
  // the flow engine. Workspace flows use .vibe sources, installed hosts use JS.
  if (import.meta.resolve("@smthrs/flows").endsWith(".ts")) await import("vibelang/register")
  const [{ Action, Interpreter }, { NodeRuntime }, { default: flow, producer }] = await Promise.all([
    import("@smthrs/flows"),
    import("@smthrs/platform-node"),
    import("../../../../.smithers/flows/factory/flow.ts")
  ])

  let invoked = 0
  const layers = Interpreter.layer(flow).pipe(
    Layer.provideMerge(
      producer(() => {
        invoked++
      })
    ),
    Layer.provideMerge(Action.layerImplementations),
    Layer.provideMerge(Action.layerCacheEnvironment({ layers: [process.version, implementation], capabilities: {} }))
  )
  const host = NodeRuntime.layerHost(
    {
      filename: join(repo.dir, "engine.db"),
      workspaceRoot: repo.root,
      owner: { hostId: "factory" }
    },
    layers
  )
  return Effect.runPromise(
    Effect.gen(function* () {
      const services = yield* Effect.context()
      return yield* Effect.promise(() =>
        fn(async (packet) => {
          const before = invoked
          const body = await Effect.runPromise(flow.execute({ packet }).pipe(Effect.provide(services)))
          return { body, reused: before === invoked }
        })
      )
    }).pipe(Effect.provide(host), Effect.provideService(References.MinimumLogLevel, "Error"), Effect.scoped)
  )
}
