// One part of //packages/ci:test (vitest.config.ts says why): the cases under test/native, holding what `held.native` names.
import { heldBy, partWorkers, replaySuite } from "./vitest.config.ts"

export default replaySuite({
  include: ["test/native/**/*.test.{ts,vibe}"],
  ...heldBy("native"),
  workers: partWorkers.native,
  part: { name: "testNative", cases: "test/native" }
})
