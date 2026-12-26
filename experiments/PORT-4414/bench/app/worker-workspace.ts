/**
 * The candidate: each step's files and result commit together in the engine's
 * own database. As the arm `sabotage` it is the negative control: every attempt
 * commits under a new name, so a step that runs again after its files landed
 * cannot find its receipt, and the harness must catch the second landing.
 */
import { TabChannel } from "@smthrs/platform-browser"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import * as Tabs from "../../src/Tabs.ts"
import * as Workspace from "../../src/Workspace.ts"
import { answerBenchmarks, editOver, engineName, phase, seed, start } from "./common.ts"

const sabotage = new URLSearchParams(location.search).get("arm") === "sabotage"

start(
  Effect.gen(function*() {
    const workspace = yield* Workspace.Workspace
    yield* seed(workspace.files)
    // Many files are one change here, so they are one commit.
    answerBenchmarks((change) => workspace.change(crypto.randomUUID(), "bulk", change))
    return (index: number) =>
      workspace.step(sabotage ? crypto.randomUUID() : "files", Schema.String, Effect.flatMap(FileSystem.FileSystem, (fs) => editOver(fs, index))).pipe(
        // The harness may kill the browser here: committed, and not yet recorded by the engine.
        Effect.tap(() => phase("committed", index)),
        Effect.mapError(String)
      )
  }),
  Tabs.serve(engineName).pipe(Layer.provideMerge(Workspace.layer), Layer.provide(TabChannel.layer))
)
