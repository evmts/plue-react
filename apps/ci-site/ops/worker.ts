import { journeyReport } from "../funnel.ts"
import { DurableObject } from "cloudflare:workers"
import { deliver, observe, type Mail } from "./flow.ts"
import { monitor, queueCanary, type CanaryNotice, type Sources } from "./monitor.ts"

interface Bindings extends Sources, Mail {
  CI_VOLUNTARY_RUNS?: string
  OBSERVER: { getByName(name: string): { tick(at: number): Promise<string> } }
}

// One host serializes scheduled deliveries. Every scheduled instant is a
// separate durable execution. A replay uses that instant's original run ID.
export class Observer extends DurableObject<Bindings> {
  private tail = Promise.resolve()
  // Private, on-demand aggregate export. Never include it in status or alert mail.
  voluntaryReport(day: string) {
    return journeyReport(this.env, day)
  }
  canaryMail(notice: CanaryNotice) {
    return queueCanary(this.ctx.storage.sql, this.env, notice, Date.now())
  }
  tick(at: number) {
    // Durable Objects can interleave requests during network I/O.
    const result = this.tail.then(() => this.runTick(at))
    this.tail = result.then(
      () => {},
      () => {}
    )
    return result
  }
  private async runTick(at: number) {
    const store = this.ctx.storage
    const last = (await store.get<number>("latest-observation")) ?? 0
    if (at < last) return "superseded"
    if (at > last) await store.put("latest-observation", at)
    const phases = monitor(store.sql, this.env, (letter) => deliver(this.env, letter), at)
    let failed = false
    const outcome = await observe(store, this.ctx.id.toString(), at, async (phase) => {
      const start = Date.now()
      const result = await phases[phase]().catch(() => "failed")
      if (result === "failed") failed = true
      console.info("ci.observe.phase", { phase, result, ms: Date.now() - start })
      return result
    })
    return failed ? "failed" : outcome
  }
}

export default {
  async scheduled(controller: { scheduledTime: number }, env: Bindings) {
    const result = await env.OBSERVER.getByName("ci-observe").tick(controller.scheduledTime)
    if (result === "failed") throw Error("CI observation delivery failed")
  }
}
