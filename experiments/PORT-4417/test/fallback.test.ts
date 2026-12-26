/** When this process must not, or cannot, answer: the packaged helper does. */
import { NodeHost } from "@smthrs/platform-node"
import assert from "node:assert/strict"
import * as nodefs from "node:fs"
import { join } from "node:path"
import { describe, it } from "node:test"
import * as InProcess from "../src/InProcessFileSystem.ts"
import * as Proc from "../src/ProcDirectory.ts"
import { directory, session } from "./support.ts"

const spawned = async (run: () => Promise<unknown>) => {
  const start = NodeHost.AtomicFileSystem.helperSpawns()
  await run()
  return NodeHost.AtomicFileSystem.helperSpawns() - start
}

describe("choosing the executor", () => {
  const root = directory("fallback")
  nodefs.writeFileSync(join(root, "a"), "a")

  it("recognizes a usable procfs and nothing else", () => {
    assert.equal(Proc.available(), true)
    assert.equal(Proc.available("/nonexistent"), false)
    // An ordinary directory with the right entry is still not procfs.
    const lookalike = directory("lookalike")
    for (let fd = 0; fd < 64; fd++) nodefs.symlinkSync("/", join(lookalike, String(fd)))
    assert.equal(Proc.available(lookalike), false)
    // procfs, but not the directory of this process's descriptors.
    assert.equal(Proc.available("/proc/sys"), false)
  })

  it("answers here by default and starts no helper", async () => {
    for (const layer of [InProcess.layer, InProcess.layerAt(root)]) {
      const own = await session(root, layer)
      assert.equal(await spawned(() => own.run(own.fs.readFileString("a"))), 0)
      await own.close()
    }
  })

  it("leaves the helper in place when the platform is not Linux", async () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!
    // Only the choice, made while the layer is built, sees the other name.
    Object.defineProperty(process, "platform", { ...platform, value: "darwin" })
    const elsewhere = await session(root, InProcess.layerAt(root)).finally(() =>
      Object.defineProperty(process, "platform", platform)
    )
    assert.equal(await spawned(() => elsewhere.run(elsewhere.fs.readFileString("a"))), 3)
    await elsewhere.close()
  })

  it("defers to a helper the operator names", async () => {
    const real = NodeHost.AtomicFileSystem.resolveHelper()
    process.env.SMITHERS_WORKSPACE_JJ_EXPORT_BINARY = real
    try {
      const named = await session(root, InProcess.layerAt(root))
      assert.equal(await spawned(() => named.run(named.fs.readFileString("a"))), 3)
      await named.close()
    } finally {
      delete process.env.SMITHERS_WORKSPACE_JJ_EXPORT_BINARY
    }
  })
})
