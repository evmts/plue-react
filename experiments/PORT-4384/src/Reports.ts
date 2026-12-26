/**
 * The door delivery reports come in through.
 *
 * Reports may arrive twice, late or out of order. A row is a fact ("this name
 * tag was seen on that message"), so storing facts as a set makes every arrival
 * order and every repeat end in the same place.
 */
import * as Signature from "@smthrs/integrations/core/Signature"
import { Effect } from "effect"
import { randomBytes } from "node:crypto"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { DatabaseSync } from "node:sqlite"

const KEY = /^[0-9a-f]{64}$/

export class Reports {
  readonly secret = randomBytes(24).toString("hex")
  url = ""
  received = 0
  refused = 0
  readonly #rows: DatabaseSync
  readonly #server: Server

  constructor(filename = ":memory:") {
    this.#rows = new DatabaseSync(filename)
    this.#rows.exec("CREATE TABLE IF NOT EXISTS reports (key TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY (key, id))")
    this.#server = createServer((request, response) => {
      const chunks: Array<Buffer> = []
      request.on("data", (chunk) => chunks.push(chunk))
      request.on("end", () => {
        const url = new URL(request.url ?? "/", "http://localhost")
        if (request.method === "GET") {
          response.setHeader("content-type", "application/json")
          return response.end(JSON.stringify(this.ids(url.searchParams.get("key") ?? "")))
        }
        void this.take(Buffer.concat(chunks).toString("utf8"), {
          address: this.url + url.search,
          signature: request.headers["x-signature-256"],
          form: request.headers["content-type"]?.includes("urlencoded") === true,
          key: url.searchParams.get("effect")
        }).then((taken) => response.writeHead(taken ? 204 : 401).end())
      })
    })
  }

  /**
   * Verifies the exact address and text that were signed, then stores what they prove. The address is
   * covered because it can carry the name tag. Returns false for a report the service did not sign.
   */
  async take(
    text: string,
    from: {
      readonly address: string
      readonly signature: string | ReadonlyArray<string> | undefined
      readonly form: boolean
      readonly key: string | null
    }
  ): Promise<boolean> {
    this.received++
    const signature = typeof from.signature === "string" ? from.signature : undefined
    const payload = `${from.address}
${text}`
    if (!await Effect.runPromise(Signature.verifySignature({ payload, secret: this.secret, signature }))) {
      this.refused++
      return false
    }
    const facts: Array<readonly [key: string, id: string]> = []
    if (from.form) facts.push([from.key ?? "", new URLSearchParams(text).get("MessageSid") ?? ""])
    else for (const event of JSON.parse(text)) facts.push([String(event.smithers_effect), String(event.sg_message_id)])
    const add = this.#rows.prepare("INSERT OR IGNORE INTO reports (key, id) VALUES (?, ?)")
    for (const [key, id] of facts) if (KEY.test(key) && id !== "") add.run(key, id)
    return true
  }

  ids(key: string): ReadonlyArray<string> {
    return this.#rows.prepare("SELECT id FROM reports WHERE key = ? ORDER BY id").all(key).map((row) => String(row.id))
  }

  async start(): Promise<this> {
    await new Promise<void>((done) => this.#server.listen(0, "127.0.0.1", done))
    this.url = `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}/reports`
    return this
  }

  async stop(): Promise<void> {
    this.#server.closeAllConnections()
    await new Promise<void>((done) => this.#server.close(() => done()))
    this.#rows.close()
  }
}
