import { type Approve } from "../src/Accounts.ts"
import { type ChangeSet, digest } from "../src/ChangeSet.ts"
import { type Host, settling } from "../src/Change.ts"
import type { LiveReport } from "../baseline/Agent.ts"
import { authored, type Seen } from "../baseline/Authored.ts"
import { improved } from "../baseline/Improved.ts"
import { original } from "../baseline/Original.ts"
import type { Report } from "../src/Settle.ts"

/**
 * - "original": the connector package as published, driven by an agent that follows its advice.
 * - "careless": the same, driven by an agent that repeats any failed call. Only here to show that repeats are counted.
 * - "improved": every write through the package's `Action.once`. Still live, still one question per write.
 * - "authored flow": a developer wrote this one job as a flow with one approval at the top.
 * - "change set": the candidate.
 */
export type Arm = "original" | "careless" | "improved" | "authored flow" | "change set"

export interface Job {
  readonly host: Host
  readonly job: string
  readonly program: string
  readonly directory: string
  readonly person: Approve
  readonly set: ChangeSet | undefined
  readonly seen: Seen | undefined
}

export const start = (arm: Arm, { directory, host, job, person, program, seen, set }: Job): { readonly run: () => Promise<LiveReport | Report>; readonly stop: () => Promise<void> } => {
  switch (arm) {
    case "original":
    case "careless": {
      const running = original(host.place, host.connections, person, directory, arm === "careless" ? "always" : "when told")
      return { run: () => running.run(program, job), stop: running.stop }
    }
    case "improved": {
      const running = improved(host.place, host.connections, person, directory, host.waits)
      return { run: () => running.run(program, job), stop: running.stop }
    }
    case "authored flow": return authored(host, job, directory, seen!)
    case "change set": return settling(host, set!, directory, new Set([digest(set!)]))
  }
}
