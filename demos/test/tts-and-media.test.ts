import assert from "node:assert/strict"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"
import { formatWebVtt } from "../harness/media.ts"
import {
  alignNarrationTimeline,
  estimateSpeakingSeconds,
  resolveTtsProvider,
  synthesizeNarration,
  ttsCacheKey
} from "../harness/tts.ts"

describe("TTS engine & narration timeline alignment", () => {
  it("selects OpenAI when API key is present, macOS say on darwin, and silent on headless linux", () => {
    assert.equal(resolveTtsProvider({ openAiApiKey: "sk-test", platform: "linux" }), "openai")
    assert.equal(resolveTtsProvider({ openAiApiKey: "", platform: "darwin" }), "say")
    assert.equal(resolveTtsProvider({ openAiApiKey: "", platform: "linux" }), "silent")
    assert.equal(resolveTtsProvider({ provider: "silent", openAiApiKey: "sk-test", platform: "darwin" }), "silent")
    assert.equal(resolveTtsProvider({ provider: "openai", openAiApiKey: "" }), "openai")
  })

  it("produces stable content-hash cache keys sensitive to text and voice", () => {
    const k1 = ttsCacheKey({
      provider: "openai",
      model: "gpt-4o-mini-tts",
      voice: "onyx",
      instructions: "a",
      text: "hi"
    })
    const k2 = ttsCacheKey({
      provider: "openai",
      model: "gpt-4o-mini-tts",
      voice: "onyx",
      instructions: "a",
      text: "hi"
    })
    const k3 = ttsCacheKey({
      provider: "openai",
      model: "gpt-4o-mini-tts",
      voice: "coral",
      instructions: "a",
      text: "hi"
    })
    assert.equal(k1, k2)
    assert.notEqual(k1, k3)
  })

  it("shifts overlapping cues forward so voiceover segments never collide", () => {
    const cues = [
      { id: "c1", atSeconds: 0.5, text: "First beat" },
      { id: "c2", atSeconds: 2.0, text: "Second beat" },
      { id: "c3", atSeconds: 12.0, text: "Third beat" }
    ]
    const durations = new Map([
      ["c1", 4.0],
      ["c2", 3.0],
      ["c3", 2.5]
    ])
    const providers = new Map([
      ["c1", "openai" as const],
      ["c2", "openai" as const],
      ["c3", "openai" as const]
    ])
    const timeline = alignNarrationTimeline(cues, durations, providers, 0.4)
    assert.equal(timeline[0].startSeconds, 0.5)
    assert.equal(timeline[0].endSeconds, 4.5)
    // Shifted from 2.0 -> 4.9 (4.5 + 0.4 gap) so it never collides with c1
    assert.equal(timeline[1].startSeconds, 4.9)
    assert.equal(timeline[1].endSeconds, 7.9)
    // c3 already starts after c2 ends + gap, so it stays at 12.0
    assert.equal(timeline[2].startSeconds, 12.0)
    assert.equal(timeline[2].endSeconds, 14.5)
  })

  it("formats valid WebVTT subtitle tracks", () => {
    const vtt = formatWebVtt([
      {
        id: "intro",
        startSeconds: 0.5,
        endSeconds: 4.25,
        durationSeconds: 3.75,
        text: "Smithers CI statically inspects workflows.",
        ttsProvider: "openai"
      }
    ])
    assert.match(vtt, /^WEBVTT\n\nintro\n00:00:00\.500 --> 00:00:04\.250\nSmithers CI statically inspects workflows\./)
  })

  it("synthesizes silent fallback clips and hits the disk cache on second run", async () => {
    const dir = mkdtempSync(join(tmpdir(), "demo-tts-test-"))
    try {
      const script = {
        cues: [{ id: "line1", atSeconds: 0, text: "Deterministic cached narration check." }]
      }
      const first = await synthesizeNarration(script, {
        cacheDir: join(dir, "cache"),
        workDir: join(dir, "work1"),
        provider: "silent"
      })
      assert.equal(first.length, 1)
      assert.equal(first[0].cacheHit, false)
      assert.ok(existsSync(first[0].audioPath))
      assert.ok(first[0].durationSeconds >= estimateSpeakingSeconds(script.cues[0].text) - 0.1)

      const second = await synthesizeNarration(script, {
        cacheDir: join(dir, "cache"),
        workDir: join(dir, "work2"),
        provider: "silent"
      })
      assert.equal(second[0].cacheHit, true)
      assert.equal(second[0].audioPath, first[0].audioPath)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
