/** One design's host as its own process, so it can be killed. */
import { type Design, type Kind, makeDesignHost } from "./designs.ts"
import { listen } from "./http.ts"

const [design, kind, provider, dir, port, background] = process.argv.slice(2)
const handler = await makeDesignHost({
  design: design as Design,
  kind: kind as Kind,
  provider: provider!,
  dir: dir!,
  background: background === "background"
})
const server = await listen(
  async (request) =>
    new URL(request.url).pathname === "/memory"
      ? Response.json({ ...process.memoryUsage(), cpu: process.cpuUsage() })
      : handler(request),
  Number(port ?? 0)
)
console.log(`PORT ${server.port}`)
