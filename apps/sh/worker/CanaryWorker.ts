import { DurableObject } from "cloudflare:workers"
import {
  CanaryMonitorCore,
  handleCanaryFetch,
  handleCanaryScheduled,
  type CanaryTickOutcome,
  type CanaryWorkerEnv,
} from "./CanaryCore.ts"

/**
 * Durable Object host serializing 5-minute canary ticks and persisting rolling
 * probe history, anti-flap state, and transition alerts in SQLite.
 */
export class CanaryMonitor extends DurableObject<CanaryWorkerEnv> {
  private readonly core: CanaryMonitorCore

  constructor(ctx: DurableObjectState, env: CanaryWorkerEnv) {
    super(ctx, env)
    this.core = new CanaryMonitorCore({
      exec: (query, ...args) => ctx.storage.sql.exec(query, ...args as Array<string | number | null>),
      transactionSync: (body) => ctx.storage.transactionSync(body),
    }, env)
  }

  tick(at: number): Promise<CanaryTickOutcome> {
    return this.core.tick(at)
  }

  latestStatus() {
    return this.core.latestStatus()
  }

  history(limit?: number) {
    return this.core.history(limit)
  }
}

export default {
  fetch(request: Request, env: CanaryWorkerEnv): Promise<Response> {
    return handleCanaryFetch(request, env)
  },
  async scheduled(
    controller: { readonly scheduledTime: number },
    env: CanaryWorkerEnv,
    ctx: { waitUntil(promise: Promise<unknown>): void },
  ): Promise<void> {
    ctx.waitUntil(handleCanaryScheduled(controller, env))
  },
}
