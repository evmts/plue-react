/** One lost answer, as a developer meets it today and with settled failures. */
import { Connectors } from "@smthrs/integrations"
import { Effect, Layer } from "effect"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { start } from "./bench/provider.ts"
import { hostLayer } from "./src/host.ts"
import { toError } from "./src/settle.ts"
import { issue, open, truth } from "./test/open.ts"

const provider = await start()
const say = (title: string, value: unknown) => console.log(`${title}\n  ${typeof value === "string" ? value : JSON.stringify(value)}`)

const summary = "[late:900] Rotate the staging certificate"
const today = await Effect.runPromise(
  Effect.gen(function*() {
    return yield* (yield* Connectors.Connectors).run("jira-software", issue(`${summary} (today)`), "c-jira-software")
  }).pipe(
    Effect.catch((e) => Effect.succeed({ reason: e.reason, outcomeUnknown: e.outcomeUnknown, retryable: e.retryable })),
    Effect.provide(Connectors.layer.pipe(Layer.provide(hostLayer(provider.url, 200))))
  )
)
say("Today, Jira loses the answer:", today)

const { settler } = await open(provider.url, join(mkdtempSync(join(tmpdir(), "port-4168-demo-")), "writes.db"))
say("Settled, the same fault:", await settler.run("ticket-1", "jira-software", issue(`${summary} (settled)`)))
const lost = await settler.run("message-1", "telegram", { chatId: 1, text: "[drop-after] deploy finished" })
if (lost.state !== "landed") say("Settled, where Telegram gives no evidence:", toError("message-1", lost).summary)
say("What the provider holds:", (await truth(provider.url)).effects)
provider.close()
