/**
 * Scaling of the chat output wire contract across payload sizes: 1 KiB,
 * 64 KiB and 512 KiB of model output per batch.
 *
 * The producer side cuts the model credential out of the text
 * (`ConfiguredModel.cutModelCredential`), frames it as `delta` frames of at
 * most 4 KiB plus the terminal `done` frame, seals the batch with its v1 digest
 * (`agentTurnJournalDigestInput` + `Sha256.digestSync`) and writes one NDJSON
 * delivery line. The consumer side parses the line, validates it against
 * `AgentTurnJournalDeliverySchema`, recomputes and compares the digest,
 * projects the batch onto the journal head (`projectAgentTurnBatch`) and
 * reassembles the text.
 *
 * Every size checks the round trip byte for byte, that no credential survives
 * anywhere on the wire, and that the projected byte count equals the canonical
 * batch's UTF-8 length. The cost per byte at 512 KiB must stay within a small
 * factor of 64 KiB: every step is linear, so a quadratic regression (string
 * concatenation in a loop, repeated re-cutting) fails the check.
 *
 * Run: `pnpm exec vitest bench --run --coverage.enabled=false test/RpcCodecStream.bench.ts`.
 */
import { canonicalize } from "@smthrs/canonical/Serializer"
import { describe, expect, test } from "vitest"
import * as AgentTurnJournal from "../src/AgentTurnJournal.ts"
import * as ConfiguredModel from "../src/ConfiguredModel.ts"
import * as Sha256 from "../src/Sha256.ts"

const sizes = [
  { label: "1 KiB", bytes: 1_024 },
  { label: "64 KiB", bytes: 64 * 1_024 },
  { label: "512 KiB", bytes: 512 * 1_024 }
] as const
const frameChars = 4_096
const runId = "run-codec-bench"
const legId = "leg-1"
const zeroHash = "0".repeat(64)
const secret = "sk-ant-api03-codecBenchSecretValue0123456789abcdefXYZ"

/** Deterministic model-like output of exactly `bytes` ASCII characters, with the credential echoed through it. */
const modelOutput = (bytes: number): { readonly text: string; readonly echoes: number } => {
  const words = ["const", "value", "=", "await", "stream", "frame", "{", "}", "return", "delta", "\n", "token"]
  let seed = 0x2545f491
  const parts: Array<string> = []
  let length = 0
  let nextEcho = 0
  while (length < bytes) {
    seed = (seed * 1_103_515_245 + 12_345) >>> 0
    // One echo of the credential first, then about one every 16 KiB.
    const echo = length >= nextEcho
    if (echo) nextEcho += 16_384
    const word = echo ? ` ${secret} ` : `${words[seed % words.length]} `
    parts.push(word)
    length += word.length
  }
  const text = parts.join("").slice(0, bytes)
  // Count whole echoes only: trimming to the exact size may cut the last word.
  return { text, echoes: text.split(secret).length - 1 }
}

const head: AgentTurnJournal.AgentTurnJournalHead = {
  version: 1,
  acceptance: {
    version: 1,
    runId,
    legId,
    ownerHash: "a".repeat(64),
    accessHash: "b".repeat(64),
    requestHash: "c".repeat(64),
    writerHash: "d".repeat(64),
    acceptedAt: 1_700_000_000_000,
    hash: "e".repeat(64)
  },
  cursor: { version: 1, runId, legId, batch: 0, position: 0, hash: zeroHash },
  bytes: 0,
  terminal: false,
  hash: "f".repeat(64)
}

const sealBatch = (frames: ReadonlyArray<Record<string, unknown>>) => {
  const unsealed = { version: 1, runId, legId, batch: 1, from: 1, previousHash: zeroHash, frames }
  return { ...unsealed, hash: Sha256.digestSync(AgentTurnJournal.agentTurnJournalDigestInput("batch", unsealed)) }
}

/** Producer: redact, frame, seal, serialize one NDJSON line. */
const encode = (text: string): string => {
  const redacted = ConfiguredModel.cutModelCredential(text, secret)
  const frames: Array<Record<string, unknown>> = []
  for (let offset = 0; offset < redacted.length; offset += frameChars) {
    frames.push({ runId, type: "delta", kind: "text", text: redacted.slice(offset, offset + frameChars) })
  }
  frames.push({ runId, type: "done", reason: "stop" })
  const batch = sealBatch(frames)
  const delivery = {
    type: "batch",
    batch,
    cursor: { version: 1, runId, legId, batch: 1, position: frames.length, hash: batch.hash }
  }
  return `${JSON.stringify(delivery)}\n`
}

/** Consumer: parse, validate, verify the digest, project, reassemble. */
const decode = (line: string): { readonly text: string; readonly bytes: number; readonly frames: number } => {
  const delivery = AgentTurnJournal.AgentTurnJournalDeliverySchema.parse(JSON.parse(line.trimEnd()))
  if (delivery.type !== "batch") throw new Error(`expected a batch delivery, got ${delivery.type}`)
  const { hash, ...unsealed } = delivery.batch
  if (Sha256.digestSync(AgentTurnJournal.agentTurnJournalDigestInput("batch", unsealed)) !== hash) {
    throw new Error("batch digest mismatch")
  }
  const projected = AgentTurnJournal.projectAgentTurnBatch(head, delivery.batch)
  if (!projected.terminal || projected.cursor.position !== delivery.batch.frames.length) {
    throw new Error("projection lost the terminal frame")
  }
  const pieces: Array<string> = []
  for (const frame of delivery.batch.frames) if (frame.type === "delta") pieces.push(frame.text)
  return { text: pieces.join(""), bytes: projected.bytes, frames: delivery.batch.frames.length }
}

interface Row {
  readonly label: string
  readonly bytes: number
  readonly wireBytes: number
  readonly frames: number
  readonly echoes: number
  readonly encodeP50Ms: number
  readonly decodeP50Ms: number
  readonly roundTripP50Ms: number
  readonly roundTripP99Ms: number
  readonly cutP50Ms: number
}

const mibPerSecond = (bytes: number, ms: number) => bytes / (1_024 * 1_024) / (ms / 1_000)

describe("@smthrs/rpc codec and stream scaling", () => {
  test("redact + frame + seal + NDJSON round trip at 1 KiB, 64 KiB, 512 KiB", async ({ bench }) => {
    const rows: Array<Row> = []
    for (const size of sizes) {
      const { text, echoes } = modelOutput(size.bytes)
      expect(text.length).toBe(size.bytes)
      expect(echoes).toBeGreaterThan(0)

      // Correctness before timing.
      const line = encode(text)
      expect(line.endsWith("\n")).toBe(true)
      expect(line.indexOf("\n")).toBe(line.length - 1)
      expect(line).not.toContain(secret)
      // Not even a long fragment of the credential crosses the wire.
      expect(line).not.toContain(secret.slice(0, 24))
      const decoded = decode(line)
      const expected = text.split(secret).join("")
      expect(decoded.text).toBe(expected)
      expect(decoded.text.length).toBe(size.bytes - echoes * secret.length)
      expect(decoded.frames).toBe(Math.ceil(expected.length / frameChars) + 1)
      expect(decoded.frames).toBeLessThanOrEqual(256)
      const { batch } = JSON.parse(line) as { readonly batch: unknown }
      expect(decoded.bytes).toBe(new TextEncoder().encode(canonicalize(batch)).byteLength)
      // A tampered byte is caught by the digest, not silently accepted.
      const tampered = line.replace(`"text":"`, `"text":"!`)
      expect(() => decode(tampered)).toThrow(/digest mismatch/)

      const iterations = size.bytes >= 512 * 1_024 ? { iterations: 20, warmupIterations: 3, time: 0, warmupTime: 0 } : {
        time: 200,
        warmupTime: 40
      }
      let wire = line
      const encodeResult = await bench(`encode ${size.label}`, () => {
        wire = encode(text)
      }).run(iterations)
      const decodeResult = await bench(`decode ${size.label}`, () => {
        if (decode(wire).text.length !== expected.length) throw new Error("short decode")
      }).run(iterations)
      const roundTrip = await bench(`round trip ${size.label}`, () => {
        if (decode(encode(text)).text !== expected) throw new Error("round trip changed the text")
      }).run(iterations)
      const cut = await bench(`cutModelCredential ${size.label}`, () => {
        ConfiguredModel.cutModelCredential(text, secret)
      }).run(iterations)

      rows.push({
        label: size.label,
        bytes: size.bytes,
        wireBytes: line.length,
        frames: decoded.frames,
        echoes,
        encodeP50Ms: encodeResult.latency.p50,
        decodeP50Ms: decodeResult.latency.p50,
        roundTripP50Ms: roundTrip.latency.p50,
        roundTripP99Ms: roundTrip.latency.p99,
        cutP50Ms: cut.latency.p50
      })
    }

    console.log(
      "\nRPC chat output codec scaling\n" +
        rows.map((row) =>
          `  ${row.label.padStart(7)}  wire=${row.wireBytes}B frames=${row.frames} echoes cut=${row.echoes}` +
          `  encode p50=${row.encodeP50Ms.toFixed(3)}ms decode p50=${row.decodeP50Ms.toFixed(3)}ms` +
          `  round trip p50=${row.roundTripP50Ms.toFixed(3)}ms p99=${row.roundTripP99Ms.toFixed(3)}ms` +
          ` (${mibPerSecond(row.bytes, row.roundTripP50Ms).toFixed(1)} MiB/s)` +
          `  cut p50=${row.cutP50Ms.toFixed(3)}ms (${mibPerSecond(row.bytes, row.cutP50Ms).toFixed(0)} MiB/s)`
        ).join("\n")
    )

    // Linear in payload: per-byte cost at 512 KiB within 3× of 64 KiB (8× the bytes).
    const mid = rows[1]!
    const large = rows[2]!
    const perByte = (ms: number, bytes: number) => ms / bytes
    for (const key of ["encodeP50Ms", "decodeP50Ms", "roundTripP50Ms", "cutP50Ms"] as const) {
      const ratio = perByte(large[key], large.bytes) / perByte(mid[key], mid.bytes)
      console.log(`  per-byte ${key} 512 KiB / 64 KiB = ${ratio.toFixed(2)}×`)
      expect(ratio).toBeLessThan(3)
    }
    // A 512 KiB batch round-trips well inside a quarter second on a loaded host.
    expect(large.roundTripP50Ms).toBeLessThan(250)
  })
})
