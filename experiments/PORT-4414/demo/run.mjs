/**
 *   node demo/run.mjs            serves the demo on loopback until interrupted
 *   node demo/run.mjs --check    drives it in Chromium: two tabs, a reload in the middle, and a rewind
 */
import assert from "node:assert/strict"
import { join } from "node:path"
import { launch, profile, scratch, serve } from "../bench/lib/serve.mjs"

const server = await serve({ demo: "demo/page.ts", "worker-workspace": "bench/app/worker-workspace.ts" })
const url = `${server.origin}/?page=demo&trial=demo&steps=10&pause=mid`
if (!process.argv.includes("--check")) console.log(`Open ${url}`)
else {
  const context = await launch(profile("demo"))
  const [first, second] = [await context.newPage(), await context.newPage()]
  await first.goto(url)
  await second.goto(url)
  await first.getByText("Ready.").waitFor()
  await second.getByText("Ready.").waitFor()
  // By keyboard alone.
  await first.getByRole("button", { name: "Let the agent" }).focus()
  await first.keyboard.press("Enter")
  await second.getByLabel("File content").filter({ hasText: "- change 0" }).waitFor()
  await first.reload()
  const content = second.getByLabel("File content").filter({ hasText: "licensed a8" })
  await content.waitFor({ timeout: 60000 })
  assert.equal(await content.textContent(), "# Changes\n- change 0\nlicensed a3\n- change 5\nlicensed a8\n")
  await second.screenshot({ path: join(scratch, "demo.png") })
  await second.getByRole("button", { name: /Go back to change/ }).last().click()
  await first.getByLabel("File content").getByText(/^# Changes\n- change 0\n$/).waitFor()
  await second.setViewportSize({ width: 360, height: 740 })
  assert.equal(await second.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
  await second.screenshot({ path: join(scratch, "demo-narrow.png") })
  console.log("ok: live in the second tab, exact after a reload, rewound in both tabs, no sideways scroll at 360 px")
  await context.close()
  server.close()
}
