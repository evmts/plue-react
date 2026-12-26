/** The package's production SQLite engine, composed the way its own write-back test composes it. */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto"
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem"
import { Action } from "@smthrs/flow"
import { EngineStore, Kernel } from "@smthrs/flows"
import { NodeRuntime } from "@smthrs/platform-node"
import { Effect, Layer, ManagedRuntime, References } from "effect"
import { join } from "node:path"

export const boot = <A>(directory: string, registration: Layer.Layer<A, never, any>) =>
  ManagedRuntime.make(
    NodeRuntime.layer(
      {
        filename: join(directory, "engine.sqlite"),
        workspaceRoot: directory,
        owner: { hostId: "port-4384" },
        // Runs of this experiment follow each other: whoever held the database before is gone.
        isAlive: () => Effect.succeed(false)
      },
      EngineStore.StepBoundary.layerTest(),
      Layer.effect(
        EngineStore.WorkspaceSandbox.WorkspaceSandbox,
        EngineStore.WorkspaceSandbox.makeMemory().pipe(Effect.map((sandbox) => sandbox.service))
      ),
      registration.pipe(Layer.provideMerge(Action.layerImplementations)) as Layer.Layer<A, never, never>
    ).pipe(Layer.provideMerge(Layer.succeed(References.MinimumLogLevel, "Error")), Layer.provide(Layer.mergeAll(
      NodeCrypto.layer,
      NodeFileSystem.layer,
      Layer.succeed(
        Kernel.Jj.Jj,
        Kernel.Jj.make({
          snapshot: () => Effect.die("this flow has no checkout"),
          restore: () => Effect.void,
          diff: () => Effect.succeed(""),
          workspaceAdd: () => Effect.void,
          workspaceForget: () => Effect.void,
          status: () => Effect.succeed("")
        })
      )
    )))
  )
