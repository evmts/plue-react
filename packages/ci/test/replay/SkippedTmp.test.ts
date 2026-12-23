import * as NodeServices from "@effect/platform-node/NodeServices"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import { mkdirSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import type { Failure, ReplayParts } from "../../src/contract/Parts.vibe"
import { skippedPart } from "../../src/replay/Environment.ts"
import { run } from "../../src/replay/index.vibe"
import { replayRoot } from "../../src/replay/Jail.ts"
import { remove, temporary } from "../cli/repo.ts"
import { job, makeSmallRepository } from "./fixture.ts"
import { options, parts } from "./TestParts.vibe"

const made: Array<string> = []
afterAll(() => {
  for (const path of made) remove(path)
})

describe("a replay's temporary directory", () => {
  it("stops the replay before anything runs, with the reason and what to change", async () => {
    const outside = temporary("skipped-in-process")
    const root = makeSmallRepository([job("a", "true")])
    made.push(outside, root)
    const under = join(outside, ".cache", "tmp")
    mkdirSync(under, { recursive: true })
    // Exercise the guard even on machines that deliberately ignore TMPDIR.
    const inCache = Layer.effect(
      FileSystem.FileSystem,
      Effect.map(FileSystem.FileSystem, (real) => ({
        ...real,
        makeTempDirectory: (settings?: Parameters<typeof real.makeTempDirectory>[0]) =>
          real.makeTempDirectory(
            settings?.prefix === replayRoot.prefix ? { ...settings, directory: under } : settings
          )
      }))
    )
    const failure = await Effect.runPromise(
      Effect.flip(
        run({ root, commits: 1, modes: ["normal"] }, parts("none") as unknown as ReplayParts<never>).pipe(
          Effect.provide(Layer.provideMerge(options as never, Layer.provideMerge(inCache, NodeServices.layer)))
        ) as Effect.Effect<unknown, Failure>
      )
    )
    expect(failure).toMatchObject({ code: "unsupported", part: "replay" })
    expect(failure.message).toContain(`${under}/${replayRoot.prefix}`)
    expect(failure.message).toContain("is under a directory named .cache")
    expect(readdirSync(under).filter((name) => name.startsWith(replayRoot.prefix))).toEqual([])
  })

  it("names the first part of a path that is such a directory, and only a whole part", () => {
    expect(skippedPart("/tmp/smithers-ci-replay-x/normal/repo")).toBeUndefined()
    expect(skippedPart("/home/me/.cache/tmp/smithers-ci-replay-x")).toBe(".cache")
    expect(skippedPart("/srv/node_modules/.cache/x")).toBe("node_modules")
    expect(skippedPart("/srv/.cachex/tmp/.temp/dist/build")).toBeUndefined()
  })
})
