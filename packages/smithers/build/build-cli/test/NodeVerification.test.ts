import * as TargetRuntime from "@smthrs/targets/Runtime"
import * as Effect from "effect/Effect"
import { mkdtemp, rm, symlink, unlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { layerNonInteractiveNodeServices, verifyTargetToolchain } from "../src/engine.ts"
import * as NodeVerification from "../src/internal/NodeVerification.ts"

it("creates an independent set only for Linux Node executions", () => {
  expect(NodeVerification.make("win32")).toBeUndefined()
  expect(NodeVerification.make("linux", { ...process.versions, bun: "1.4.0" })).toBeUndefined()
  expect(NodeVerification.make("linux", { ...process.versions, electron: "1" })).toBeUndefined()
  const first = NodeVerification.make("linux")
  expect(first).toBeInstanceOf(Set)
  expect(first).not.toBe(NodeVerification.make("linux"))
})

describe.skipIf(process.platform === "win32")("Node target verification", () => {
  const version = process.versions.node
  let root: string
  let node: string
  let calls: number
  let checked: Set<string>
  const measure = Effect.sync(() => {
    calls++
    return version
  })
  const run = (path: string | undefined, requirement = ">=1", current = process.execPath) =>
    Effect.runPromise(
      NodeVerification.verify(measure, requirement, path, current).pipe(
        Effect.provideService(NodeVerification.Verified, checked)
      )
    )

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "smithers-node-check-"))
    node = join(root, "node")
    await symlink(process.execPath, node)
    calls = 0
    checked = new Set()
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it("reuses a matching successful probe only in this execution and for this requirement", async () => {
    const path = join(root, "missing") + ":" + root
    expect(await run(path)).toBe(version)
    expect(await run(path)).toBe(version)
    expect(calls).toBe(1)
    await run(path, ">=2")
    checked = new Set()
    await run(path)
    await Effect.runPromise(NodeVerification.verify(measure, ">=1", path))
    expect(calls).toBe(4)
  })

  it("checks PATH precedence and symlink replacement before every reuse", async () => {
    await run(root)
    await run(undefined)
    await run(":" + root)
    await run("./tools:" + root)
    await run(join(root, "missing"))
    await run(root, ">=1", join(root, "missing"))
    await unlink(node)
    await writeFile(node, "#!/bin/sh\necho v1.0.0\n", { mode: 0o755 })
    await run(root)
    await run(root)
    expect(calls).toBe(8)
  })

  it("runs a real target probe and refuses a shadowing wrapper even after a success", async () => {
    const verify = (requirement: string) => {
      const runtime = TargetRuntime.ResolvedNodeRuntime.make({ name: "node", executable: "node", version: requirement })
      return Effect.runPromise(
        verifyTargetToolchain({ runtime, packageManager: undefined }, root, { PATH: root }).pipe(
          Effect.provideService(NodeVerification.Verified, checked),
          Effect.provide(layerNonInteractiveNodeServices),
          Effect.result
        )
      )
    }
    expect((await verify(version))._tag).toBe("Success")
    if (process.platform === "linux") expect(checked.has(version)).toBe(true)
    expect((await verify("999.0.0"))._tag).toBe("Failure")
    await unlink(node)
    await writeFile(node, "#!/bin/sh\necho v1.0.0\n", { mode: 0o755 })
    expect((await verify(version))._tag).toBe("Failure")
  })

  it("keeps refusals, other versions and mid-probe replacements out of the set", async () => {
    const verify = <E>(probe: Effect.Effect<string, E>) =>
      Effect.runPromise(
        NodeVerification.verify(probe, ">=1", root, process.execPath).pipe(
          Effect.provideService(NodeVerification.Verified, checked)
        )
      )
    await expect(verify(Effect.fail("refused"))).rejects.toBeDefined()
    expect(await verify(Effect.succeed("other"))).toBe("other")
    await verify(Effect.promise(async () => {
      await unlink(node)
      return version
    }))
    expect(checked.size).toBe(0)
  })
})
