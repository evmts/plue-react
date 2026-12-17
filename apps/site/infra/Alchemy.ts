// Both static-site stacks use the workspace's installed, patched Alchemy CLI and provider.
import { DurableObject, KV, providers, RateLimit, state, Worker } from "@alchemy.run/cloudflare"
export { Stack } from "../../bug-worker/node_modules/alchemy/lib/index.js"
export const Cloudflare = { DurableObject, KV, providers, RateLimit, state, Worker } as const
