/**
 * Best on the current stack: the same ZenFS mount without its preload, a redo
 * journal around each step, a barrier that proves the files are stored, and
 * the leader's mount served to every tab.
 */
import { TabChannel } from "@smthrs/platform-browser"
import * as Effect from "effect/Effect"
import type * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as Tabs from "../../src/Tabs.ts"
import { Workspace } from "../../src/Workspace.ts"
import { answerBenchmarks, editOver, engineName, phase, seed, start } from "./common.ts"
import * as Journal from "./Journal.ts"
import * as Served from "./Served.ts"
import { mount } from "./zenfs.ts"

/** Mounts once, and only when this worker leads: a mount made earlier would not know what the last leader wrote. */
let opened: Promise<{ fs: FileSystem.FileSystem; stored: Effect.Effect<void>; served: Effect.Success<ReturnType<typeof Served.make>> }>
const mounted = Effect.promise(() =>
  opened ??= Effect.runPromise(Effect.gen(function*() {
    const { fs, stored } = yield* mount
    yield* seed(fs)
    return { fs, stored, served: yield* Served.make(fs) }
  }))
)

start(
  Effect.gen(function*() {
    const { fs, served, stored } = yield* mounted
    answerBenchmarks((change) => Effect.tap(change(served.volume), () => stored))
    let running = -1
    const step = Journal.make(
      fs,
      stored,
      Effect.suspend(() => phase("committed", running)),
      (changes) => served.notify("step", changes)
    )
    return (index: number) => {
      running = index
      return Effect.mapError(step("files", (draft) => editOver(draft, index)), String)
    }
  }),
  Tabs.serve(engineName).pipe(
    Layer.provide(Layer.effect(Workspace, Effect.map(mounted, ({ served }) => served.service))),
    Layer.provide(TabChannel.layer)
  )
)
