/**
 * Runs an external write and answers what happened, not only that the answer
 * was lost.
 */
import { SmithersError } from "@smthrs/errors"
import { randomUUID } from "node:crypto"
import { setTimeout as sleep } from "node:timers/promises"
import type { Contract, Fields, Operation, Plan, Reply } from "./contracts.ts"
import type { Ledger, Row } from "./ledger.ts"

export type Verdict =
  /** It happened, once. `via` says which evidence proved it. */
  | { readonly state: "landed"; readonly via: "answer" | "search" | "callback"; readonly receipt: Fields }
  /** It did not happen. */
  | { readonly state: "not-applied"; readonly reason: string }
  /** Nobody can tell from here. Calling `settle` again resumes the search. */
  | { readonly state: "undecided"; readonly check: string }

/** What one exchange proved. `clear` means the request was never applied. */
export type Answer =
  | { readonly _: "reply"; readonly reply: Reply }
  | { readonly _: "clear"; readonly reason: string; readonly retryAfterMillis?: number }
  | { readonly _: "lost" }

export interface Options {
  readonly ledger: Ledger
  readonly operations: ReadonlyArray<Operation>
  readonly contracts: Readonly<Record<string, Contract>>
  readonly exchange: (service: string, plan: Plan) => Promise<Answer>
  /** How long one call may keep looking before it answers `undecided`. */
  readonly patienceMs: number
  readonly maxSends?: number
  readonly now?: () => number
}

/** The failure an undecided or unapplied write raises, on the shipped class. */
export const toError = (key: string, verdict: Exclude<Verdict, { state: "landed" }>): SmithersError =>
  verdict.state === "not-applied"
    ? new SmithersError("INTEGRATION_ERROR", `The write was not applied: ${verdict.reason}.`, {
      reason: "delivery-failed",
      retryable: false,
      outcomeUnknown: false,
      settlement: { key, state: verdict.state }
    })
    : new SmithersError("INTEGRATION_ERROR", `The write may have been applied. To find out, ${verdict.check}.`, {
      reason: "delivery-failed",
      retryable: false,
      outcomeUnknown: true,
      settlement: { key, state: verdict.state, check: verdict.check }
    })

export const make = (options: Options) => {
  const { exchange, ledger } = options
  const now = options.now ?? Date.now
  const maxSends = options.maxSends ?? 4
  const operationOf = (service: string): Operation => {
    const operation = options.operations.find((item) => item.service === service && item.kind === "write")
    if (operation === undefined) throw new SmithersError("INVALID_INPUT", `No write operation for "${service}".`)
    return operation
  }
  const contractOf = (service: string): Contract =>
    options.contracts[service] ?? { mode: "opaque", check: `look for it in ${service}` }
  const finish = (row: Row, verdict: Verdict): Verdict =>
    JSON.parse(ledger.finish(row.key, JSON.stringify(verdict))) as Verdict

  /** Looks once. `gone` is only as good as the moment the look started; the caller judges that. */
  const look = async (
    row: Row,
    contract: Contract,
    operation: Operation,
    input: Fields
  ): Promise<{ found: Fields } | "gone" | "changed" | "unreadable"> => {
    try {
      if (contract.mode === "claim" || contract.mode === "marker") {
        const answer = await exchange(row.service, contract.find(input, row.identity))
        if (answer._ !== "reply" || answer.reply.status !== 200) return "unreadable"
        const hit = contract.found(answer.reply)
        return hit === undefined ? "gone" : { found: operation.decode(hit, input) }
      }
      if (contract.mode === "state") {
        const answer = await exchange(row.service, contract.read(input))
        if (answer._ !== "reply" || answer.reply.status !== 200) return "unreadable"
        const value = contract.value(answer.reply)
        if (value === contract.wanted(input)) return { found: operation.decode(answer.reply, input) }
        return value === row.before ? "gone" : "changed"
      }
      return "unreadable"
    } catch {
      return "unreadable"
    }
  }

  const stamped = (contract: Contract, plan: Plan, identity: string): Plan =>
    "stamp" in contract ? contract.stamp(plan, identity) : plan

  const settle = async (key: string): Promise<Verdict> => {
    const deadline = now() + options.patienceMs
    let pause = 50
    let refusal: string | undefined
    const wait = async (ms = pause) => {
      pause = Math.min(pause * 2, 500)
      await sleep(Math.max(1, Math.min(ms, deadline - now())))
    }
    for (;;) {
      const row = ledger.get(key)
      if (row === undefined) throw new SmithersError("INVALID_INPUT", `No write recorded under "${key}".`)
      if (row.verdict !== null) return JSON.parse(row.verdict) as Verdict
      const operation = operationOf(row.service)
      const contract = contractOf(row.service)
      const input = JSON.parse(row.input) as Fields

      let send = !row.open
      if (row.open) {
        if (contract.mode === "opaque") return { state: "undecided", check: contract.check }
        if (contract.mode === "callback") {
          if (now() >= deadline) return { state: "undecided", check: "wait for the provider's delivery callback" }
          await wait()
          continue
        }
        const startedAt = now()
        const seen = await look(row, contract, operation, input)
        if (typeof seen === "object") return finish(row, { state: "landed", via: "search", receipt: seen.found })
        if (seen === "changed") {
          return { state: "undecided", check: "read the item: someone changed it after this write was sent" }
        }
        const proven = seen === "gone" &&
          (contract.mode === "claim" || startedAt >= row.sentAt + contract.settleMs)
        if (proven && refusal !== undefined) return finish(row, { state: "not-applied", reason: refusal })
        // A claimed id is always safe to send again, so only time bounds it.
        if (proven && contract.mode !== "claim" && row.attempt >= maxSends) {
          return finish(row, { state: "not-applied", reason: "every attempt was lost and the search proves absence" })
        }
        if (now() >= deadline) {
          return {
            state: "undecided",
            check: proven ? "settle again; it has not been applied so far" : "settle again later; the search is not complete"
          }
        }
        if (!proven) {
          const horizon = seen === "gone" && "settleMs" in contract ? row.sentAt + contract.settleMs - now() : pause
          await wait(Math.min(pause, Math.max(1, horizon)))
          continue
        }
        if (contract.mode === "claim" && row.attempt > 1) await wait()
        send = true
      }

      if (send) {
        if (!row.open && row.attempt >= maxSends) return finish(row, { state: "not-applied", reason: "the provider kept refusing" })
        if (contract.mode === "state" && row.before === null) {
          const answer = await exchange(row.service, contract.read(input))
          if (answer._ !== "reply" || answer.reply.status !== 200) {
            return finish(row, { state: "not-applied", reason: "the item could not be read first" })
          }
          ledger.remember(key, contract.value(answer.reply))
        }
        let plan: Plan
        try {
          plan = stamped(contract, operation.request(input), row.identity)
        } catch {
          return finish(row, { state: "not-applied", reason: "the input is invalid" })
        }
        if (!ledger.claim(key, row.attempt, now())) continue
        const answer = await exchange(row.service, plan)
        if (answer._ === "lost") continue
        if (answer._ === "clear") {
          if (!row.open) ledger.close(key, row.attempt + 1)
          if (answer.retryAfterMillis === undefined) {
            if (!row.open) return finish(row, { state: "not-applied", reason: answer.reason })
            refusal = answer.reason
            continue
          }
          // A throttled write is known not to have happened, so waiting for quota is not doubt.
          if (now() + answer.retryAfterMillis >= deadline) {
            return { state: "not-applied", reason: `${answer.reason}; settle again to resume` }
          }
          await sleep(answer.retryAfterMillis)
          continue
        }
        let receipt: Fields
        try {
          receipt = operation.decode(answer.reply, input)
        } catch {
          continue // a 2xx we cannot read may have been applied
        }
        return finish(row, { state: "landed", via: "answer", receipt })
      }
    }
  }

  return {
    settle,
    /** Records the write under `key` and settles it. The same key never means two writes. */
    run: (key: string, service: string, input: Fields): Promise<Verdict> => {
      operationOf(service)
      const text = JSON.stringify(input)
      const row = ledger.admit(key, service, text, randomUUID())
      if (row.service !== service || row.input !== text) {
        throw new SmithersError("INVALID_INPUT", "This key was already used for a different write.", { key })
      }
      return settle(key)
    },
    /** Accepts evidence from a verified provider callback. The host verifies the signature first. */
    report: (identity: string, receipt: Fields): boolean =>
      ledger.report(identity, JSON.stringify({ state: "landed", via: "callback", receipt } satisfies Verdict))
  }
}
