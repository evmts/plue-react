/** Today: the published `BrowserFileSystem` over ZenFS on IndexedDB, composed as the package's README shows. */
import * as Effect from "effect/Effect"
import { answerBenchmarks, editOver, seed, start } from "./common.ts"
import * as Served from "./Served.ts"
import { mount } from "./zenfs.ts"

start(Effect.gen(function*() {
  const { fs, sync } = yield* mount
  yield* seed(fs)
  const { volume } = yield* Served.make(fs)
  answerBenchmarks((change) => Effect.tap(change(volume), () => sync))
  return (index: number) => Effect.tap(editOver(fs, index), () => sync)
}))
