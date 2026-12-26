import { expect, it } from "vitest"
import { needsReplayHome } from "./replayHome.ts"

const runner = "/home/runner/work/smithers/smithers/packages/ci/"
const synthetic = "/smthrs/home"

it("keeps the installed CLI visible only in the nested runner layout", () => {
  expect(needsReplayHome(runner, synthetic, synthetic)).toBe(true)
  expect(needsReplayHome("/work/src/packages/ci/", synthetic, synthetic)).toBe(false)
  expect(needsReplayHome("/homework/packages/ci/", synthetic, synthetic)).toBe(false)
})

it("preserves the runner account and explicit home overrides outside that layout", () => {
  expect(needsReplayHome(runner, "/home/runner", "/home/runner")).toBe(false)
  expect(needsReplayHome(runner, synthetic, "/home/runner")).toBe(false)
  expect(needsReplayHome(runner, "/tmp/test-home", synthetic)).toBe(false)
  expect(needsReplayHome(runner, undefined, synthetic)).toBe(false)
})
