/**
 * Failures whose cause is known, because the cause is what was provoked.
 *
 * Each family breaks one thing on purpose, over and over, with different
 * names, paths, numbers and times, and records the message the real runtime
 * wrote: Node, V8, SQLite, a local HTTP server, a child process, Effect's
 * schemas. Families marked `composed` write their own text in the style of a
 * service that cannot be called here.
 *
 * `development` families were in view while the fingerprint was written.
 * `heldOut` families were written after it was frozen (`Accuracy.ts` prints
 * both, and the digest of the file that was frozen).
 */

import * as Schema from "effect/Schema"
import { execFileSync, spawn } from "node:child_process"
import { mkdirSync, readFileSync, readdirSync } from "node:fs"
import { createServer } from "node:http"
import { connect, type AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { gunzipSync, gzipSync } from "node:zlib"

export interface Occurrence {
  readonly action: string
  readonly tag: string
  readonly message: string
}

export interface Family {
  readonly label: string
  readonly composed?: true
  readonly make: (random: Random, port: number) => Occurrence | Promise<Occurrence>
}

export interface Random {
  readonly next: () => number
  readonly int: (below: number) => number
  readonly pick: <A>(from: ReadonlyArray<A>) => A
  readonly text: (length: number, alphabet?: string) => string
}

/** A seeded generator: the same seed gives the same corpus and the same store. */
export const random = (seed: number): Random => {
  let state = seed >>> 0
  const next = () => {
    state = (state + 0x9e3779b9) >>> 0
    let mixed = state
    mixed = Math.imul(mixed ^ (mixed >>> 16), 0x21f0aaad)
    mixed = Math.imul(mixed ^ (mixed >>> 15), 0x735a2d97)
    return ((mixed ^ (mixed >>> 15)) >>> 0) / 0x100000000
  }
  const int = (below: number) => Math.floor(next() * below)
  return {
    next,
    int,
    pick: (from) => from[int(from.length)]!,
    text: (length, alphabet = "abcdefghijklmnopqrstuvwxyz0123456789") =>
      Array.from({ length }, () => alphabet[int(alphabet.length)]).join("")
  }
}

const words = [
  "amber", "basil", "cedar", "delta", "ember", "fjord", "grove", "harbor", "indigo", "juniper", "kelp", "lagoon",
  "maple", "nectar", "onyx", "pebble", "quartz", "raven", "sable", "tundra", "umber", "velvet", "willow", "zephyr"
]

const thrown = (action: string, tag: string, attempt: () => unknown): Occurrence => {
  try {
    attempt()
  } catch (error) {
    return { action, tag, message: error instanceof Error ? error.message : String(error) }
  }
  throw new Error(`${action} did not fail`)
}

const rejected = async (action: string, tag: string, attempt: () => Promise<unknown>): Promise<Occurrence> => {
  try {
    await attempt()
  } catch (error) {
    return { action, tag, message: error instanceof Error ? error.message : String(error) }
  }
  throw new Error(`${action} did not fail`)
}

const table = new DatabaseSync(":memory:")
table.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT UNIQUE, amount INTEGER CHECK (amount > 0));
  INSERT INTO users (email, amount) VALUES ('taken@example.com', 1)`)

const Order = Schema.Struct({ id: Schema.String, quantity: Schema.Number })

export const development: ReadonlyArray<Family> = [
  {
    label: "missing config file",
    make: (r) =>
      thrown("build/configure", "ConfigError", () => readFileSync(`/tmp/build-${r.text(8)}/config.json`))
  },
  { label: "path is a directory", make: (r) => thrown("build/read", "ReadError", () => readFileSync(join(tmpdir(), ".", r.pick(["", "."])))) },
  {
    label: "reply is not JSON",
    make: (r) => thrown("crm/parse", "ParseError", () => JSON.parse(`<html ${r.pick(words)} ${r.text(12)}>`))
  },
  { label: "reply was cut short", make: (r) => thrown("crm/parse", "ParseError", () => JSON.parse(`{"id": ${r.int(9999)}`)) },
  {
    label: "missing items",
    make: () => thrown("cart/total", "TypeError", () => (undefined as unknown as { items: unknown }).items)
  },
  {
    label: "missing customer",
    make: () => thrown("cart/total", "TypeError", () => (undefined as unknown as { customer: unknown }).customer)
  },
  {
    label: "database is down",
    make: () =>
      new Promise((resolve) => {
        const socket = connect({ host: "127.0.0.1", port: 9 })
        socket.on("error", (error) => resolve({ action: "db/query", tag: "SqlError", message: error.message }))
      })
  },
  {
    label: "email already taken",
    make: () =>
      thrown("users/create", "SqlError", () =>
        table.prepare("INSERT INTO users (email, amount) VALUES (?, 1)").run("taken@example.com"))
  },
  {
    label: "request timed out",
    make: (r) =>
      rejected("crm/fetch", "TimeoutError", () => {
        const milliseconds = 1 + r.int(3)
        return new Promise((_, reject) => {
          const signal = AbortSignal.timeout(milliseconds)
          signal.addEventListener("abort", () => reject(new Error(`${signal.reason.message} after ${milliseconds * 1000}ms`)))
        })
      })
  },
  {
    label: "order fails its schema",
    make: (r) =>
      thrown("orders/decode", "SchemaError", () =>
        Schema.decodeUnknownSync(Order)({ id: r.text(10), quantity: r.pick(words) }))
  },
  ...[503, 429].map((status): Family => ({
    label: `payments answers ${status}`,
    make: (r, port) =>
      rejected("payments/charge", "HttpError", async () => {
        const url = `http://127.0.0.1:${port}/v1/charges/ch_${r.text(14)}`
        const response = await fetch(url, { headers: { "x-status": String(status) } })
        throw new Error(`POST https://payments.example/v1/charges/${url.split("/").at(-1)} responded ${response.status} ${response.statusText} after ${r.int(900) + 40}ms`)
      })
  })),
  ...[1, 137].map((code): Family => ({
    label: `build exits ${code}`,
    make: (r) =>
      thrown("build/run", "ProcessError", () => {
        const shard = r.int(64)
        try {
          execFileSync("/bin/sh", ["-c", `exit ${code}`], { stdio: "pipe" })
        } catch (error) {
          throw new Error(`build --shard ${shard} --out /tmp/out-${r.text(6)} exited with code ${(error as { status: number }).status}`)
        }
      })
  }))
]

const people = [
  "maria", "tomas", "aiko", "femi", "ingrid", "rafael", "noor", "pavel", "yuki", "zainab", "oskar", "lucia", "dmitri",
  "hana", "kwame", "sofia"
]
const composed = (action: string, tag: string, message: string): Occurrence => ({ action, tag, message })

/** Written after `src/Fingerprint.ts` was frozen, and never used to change it. */
export const heldOut: ReadonlyArray<Family> = [
  {
    label: "host does not resolve",
    make: (r) =>
      new Promise((resolve) => {
        const socket = connect({ host: `db-${r.text(5)}.invalid`, port: 5432 })
        socket.on("error", (error) => resolve({ action: "db/connect", tag: "SqlError", message: error.message }))
      })
  },
  {
    label: "archive is not gzip",
    make: (r) => thrown("cache/unpack", "CacheError", () => gunzipSync(Buffer.from(r.text(20 + r.int(20)))))
  },
  {
    label: "archive is truncated",
    make: (r) => thrown("cache/unpack", "CacheError", () => gunzipSync(gzipSync(r.text(400)).subarray(0, 60 + r.int(60))))
  },
  {
    label: "quantity is not a whole number",
    make: (r) => thrown("orders/quantity", "SyntaxError", () => BigInt(`${r.int(90) + 1}.${r.int(9) + 1}`))
  },
  {
    label: "read past the end of a frame",
    make: (r) =>
      thrown("wire/decode", "RangeError", () => Buffer.alloc(4 + r.int(12)).readUInt32LE(100 + r.int(9000)))
  },
  {
    label: "search pattern is invalid",
    make: (r) => thrown("search/compile", "SyntaxError", () => new RegExp(`(${r.pick(words)}${r.int(99)}`))
  },
  {
    label: "date is invalid",
    make: (r) => thrown("report/range", "RangeError", () => new Date(`not a date: ${r.pick(words)}`).toISOString())
  },
  {
    label: "job links to itself",
    make: () =>
      thrown("jobs/save", "TypeError", () => {
        class Job {
          parent: Job = this
        }
        JSON.stringify(new Job())
      })
  },
  {
    label: "output directory already exists",
    make: (r) =>
      thrown("build/prepare", "PlatformError", () => {
        const existing = readdirSync("/usr/lib")
        mkdirSync(`/usr/lib/${existing[r.int(existing.length)]}`)
      })
  },
  {
    label: "tool is not installed",
    make: () =>
      new Promise((resolve) => {
        spawn("smithers-missing-linter", []).on("error", (error) =>
          resolve({ action: "lint/run", tag: "PlatformError", message: error.message }))
      })
  },
  {
    label: "column was never migrated",
    make: (r) => thrown("users/touch", "SqlError", () => table.prepare(`UPDATE users SET seen_at = ${r.int(1e9)}`).run())
  },
  {
    label: "amount must be positive",
    make: (r) =>
      thrown("users/create", "SqlError", () =>
        table.prepare("INSERT INTO users (email, amount) VALUES (?, ?)").run(`${r.text(8)}@example.com`, -r.int(50)))
  },
  {
    label: "price is not a number",
    make: (r) =>
      thrown("orders/price", "SchemaError", () => Schema.decodeUnknownSync(Order)({ id: r.text(6), quantity: `${r.int(50)}` }))
  },
  {
    label: "module is missing from the image",
    composed: true,
    make: (r) =>
      composed("worker/boot", "ModuleError",
        `Cannot find module 'sharp'\nRequire stack:\n- /srv/app-${r.text(7)}/dist/worker.js\n- /srv/app-${r.text(7)}/dist/index.js`)
  },
  {
    label: "no seat for the person",
    composed: true,
    make: (r) => composed("seats/find", "SeatError", `No seat for ${r.pick(people)} in workspace ${r.pick(words)}`)
  },
  {
    label: "model is overloaded",
    composed: true,
    make: (r) => composed("agent/turn", "ModelError", `Overloaded (request_id: req_${r.text(20)})`)
  },
  {
    label: "prompt is too long",
    composed: true,
    make: (r) => composed("agent/turn", "ModelError", `prompt is too long: ${200_000 + r.int(90_000)} tokens > 200000 maximum`)
  },
  {
    label: "credit ran out",
    composed: true,
    make: () => composed("agent/turn", "ModelError", "Your credit balance is too low to access the API")
  },
  {
    label: "argument has the wrong type",
    composed: true,
    make: (r) =>
      composed("check/types", "CheckError",
        `src/${r.pick(words)}/${r.pick(words)}.ts(${r.int(400)},${r.int(80)}): error TS2345: Argument of type 'string' is not assignable to parameter of type 'number'.`)
  },
  {
    label: "name is not defined",
    composed: true,
    make: (r) =>
      composed("check/types", "CheckError",
        `src/${r.pick(words)}/${r.pick(words)}.ts(${r.int(400)},${r.int(80)}): error TS2304: Cannot find name '${r.pick(words)}'.`)
  },
  {
    label: "test disagrees",
    composed: true,
    make: (r) => composed("check/tests", "CheckError", `AssertionError: expected ${r.int(90)} to be ${r.int(90)} // Object.is equality`)
  },
  {
    label: "deploy key expired",
    composed: true,
    make: (r) =>
      composed("deploy/push", "AuthError",
        `token ${r.text(8)}… expired at 2026-0${1 + r.int(9)}-1${r.int(9)}T0${r.int(9)}:1${r.int(9)}:00Z; ask an admin to rotate it`)
  },
  {
    label: "branch moved",
    composed: true,
    make: (r) => composed("deploy/push", "ConflictError", `expected ${r.pick(words)}/${r.pick(words)} at ${r.text(40, "0123456789abcdef")}, found ${r.text(40, "0123456789abcdef")}`)
  }
]

/** Failures no reading of the message can sort out: where the rules must be expected to go wrong. */
export const adverse: ReadonlyArray<Family> = [
  // One word is the cause, and takes more values than a name is allowed before it is masked.
  ...["items", "customer", "address", "coupon", "currency", "locale", "basket", "invoice"].map((property): Family => ({
    label: `missing ${property}`,
    make: () => thrown("cart/total", "TypeError", () => (undefined as unknown as Record<string, unknown>)[property])
  })),
  // Two services are down and the message names neither.
  ...["search", "billing"].map((service): Family => ({
    label: `${service} is down`,
    make: () => rejected("sync/pull", "TypeError", () => fetch("http://127.0.0.1:9"))
  }))
]

/** Runs `use` with the port of a local server that answers with the status it is asked for. */
export const withServer = async <A>(use: (port: number) => Promise<A>): Promise<A> => {
  const server = createServer((request, response) => {
    response.statusCode = Number(request.headers["x-status"] ?? 200)
    response.end()
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  try {
    return await use((server.address() as AddressInfo).port)
  } finally {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  }
}
