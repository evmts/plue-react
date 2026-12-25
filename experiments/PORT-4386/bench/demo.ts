/**
 * One 6 s answer over a bad link: `npm run demo`. The link is reset three times. In the `log` design the host is also
 * killed with SIGKILL and restarted. `today` waits 150 ms, not its real 1 to 16 s, before it asks again. Prints what a
 * person watching the answer sees.
 */
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import type { Design } from "./designs.ts"
import { makeLink } from "./link.ts"
import { measure } from "./measure.ts"
import { spawnHost, spawnScript } from "./processes.ts"

const provider = await spawnScript("provider.ts", [])
const upstream = `http://127.0.0.1:${provider.port}`
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

for (const design of ["today", "log"] as const satisfies ReadonlyArray<Design>) {
  const dir = mkdtempSync(`${tmpdir()}/port-4386-`)
  const start = (port?: number) =>
    spawnHost({ design, kind: "openai", provider: upstream, dir, background: true, port })
  let host = await start()
  const link = await makeLink(host.port, { cutsAt: [1_000, 2_200, 5_000], downMs: 100 })
  link.start()
  const modelId = `syn-n600-r100-t${design}`
  const answer = measure({ design, port: link.port, modelId, id: "demo", waitMs: 150 })
  if (design === "log") {
    await sleep(3_000)
    await host.kill()
    host = await start(host.port)
  }
  const { ms, restarts, stallMs, whole } = await answer
  const { calls, tokens } = await (await fetch(`${upstream}/stats?tag=${design}`)).json()
  console.log(
    `${design.padEnd(5)}  ${whole ? "one whole answer" : "NO ANSWER"} after ${(ms / 1_000).toFixed(1)} s; ` +
      `${restarts} restarts on screen; longest wait ${(stallMs / 1_000).toFixed(1)} s; ` +
      `${calls} provider calls, ${tokens} output tokens paid for 600`
  )
  link.close()
  await host.kill()
}
await provider.kill()
process.exit(0)
