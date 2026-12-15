import { createHash } from "node:crypto"
let worker
process.on("disconnect", () => process.exit())
process.on("message", async () => {
  try {
    const { session } = await import("./engine.mjs")
    if (worker && !worker.intact()) {
      await worker.close()
      worker = undefined
    }
    const cold = !worker
    worker ??= await session()
    const { inventory, emitted, selected, ms } = await worker.validate()
    process.send({
      inventoryHash: createHash("sha256").update(JSON.stringify(inventory)).digest("hex"),
      cold, ms, emitted: emitted.length, selected,
      passed: inventory.filter((t) => t[2] === "pass").length,
      skipped: inventory.filter((t) => t[2] === "skip").length
    })
  } catch (error) {
    process.send({ error: error.stack ?? String(error) })
  }
})
