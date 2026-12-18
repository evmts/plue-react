import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { NarrationCue, NarrationScript, ResolvedNarrationCue, TtsProvider } from "./schema.ts"

/**
 * Options controlling TTS backend selection and content-hash audio caching.
 *
 * @since 1.0.0
 */
export interface TtsOptions {
  readonly cacheDir: string
  readonly workDir: string
  readonly provider?: "auto" | TtsProvider
  readonly openAiApiKey?: string
  readonly model?: string
  readonly voice?: string
  readonly instructions?: string
  readonly platform?: NodeJS.Platform
}

/**
 * One synthesized cue audio clip on disk with its exact probed duration.
 *
 * @since 1.0.0
 */
export interface SynthesizedClip {
  readonly id: string
  readonly audioPath: string
  readonly durationSeconds: number
  readonly provider: TtsProvider
  readonly cacheHit: boolean
}

/**
 * Resolves the active TTS provider using explicit override, `OPENAI_API_KEY`,
 * macOS `say`, or headless `silent` fallback so CI never breaks.
 *
 * @since 1.0.0
 */
export const resolveTtsProvider = (options: {
  readonly provider?: string
  readonly openAiApiKey?: string
  readonly platform?: NodeJS.Platform
}): TtsProvider => {
  const requested = (options.provider ?? "auto").toLowerCase()
  if (requested === "openai") return "openai"
  if (requested === "say") return "say"
  if (requested === "silent") return "silent"
  if (options.openAiApiKey && options.openAiApiKey.trim().length > 0) return "openai"
  if ((options.platform ?? process.platform) === "darwin") return "say"
  return "silent"
}

/**
 * Computes a deterministic cache key for a single TTS narration line so
 * unchanged lines are never re-synthesized or re-billed.
 *
 * @since 1.0.0
 */
export const ttsCacheKey = (input: {
  readonly provider: TtsProvider
  readonly model: string
  readonly voice: string
  readonly instructions: string
  readonly text: string
}): string =>
  createHash("sha256")
    .update(JSON.stringify([input.provider, input.model, input.voice, input.instructions, input.text]))
    .digest("hex")
    .slice(0, 24)

/**
 * Estimates natural speaking duration in seconds for silent-with-captions fallback.
 *
 * @since 1.0.0
 */
export const estimateSpeakingSeconds = (text: string): number => {
  const words = text.trim().split(/\s+/).filter((word) => word.length > 0).length
  return Math.max(1.8, Math.round((words / 2.6) * 100) / 100)
}

/**
 * Aligns narration cues against actual audio clip durations so voiceover
 * segments never collide, overlap, or get truncated.
 *
 * @since 1.0.0
 */
export const alignNarrationTimeline = (
  cues: ReadonlyArray<NarrationCue>,
  durationsById: ReadonlyMap<string, number>,
  providersById: ReadonlyMap<string, TtsProvider>,
  minGapSeconds = 0.35
): ReadonlyArray<ResolvedNarrationCue> => {
  const ordered = [...cues].sort((left, right) => left.atSeconds - right.atSeconds)
  const resolved: Array<ResolvedNarrationCue> = []
  let cursor = 0
  for (const cue of ordered) {
    const rawDuration = durationsById.get(cue.id) ?? estimateSpeakingSeconds(cue.text)
    const durationSeconds = Math.round(Math.max(rawDuration, cue.minDurationSeconds ?? 0) * 1000) / 1000
    const startSeconds = Math.round(Math.max(cue.atSeconds, cursor) * 1000) / 1000
    const endSeconds = Math.round((startSeconds + durationSeconds) * 1000) / 1000
    resolved.push({
      id: cue.id,
      startSeconds,
      endSeconds,
      durationSeconds,
      text: cue.text,
      ttsProvider: providersById.get(cue.id) ?? "silent"
    })
    cursor = endSeconds + minGapSeconds
  }
  return resolved
}

const probeAudioDuration = (filePath: string): number => {
  const output = execFileSync(
    "ffprobe",
    ["-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", filePath],
    { encoding: "utf8" }
  ).trim()
  const parsed = Number.parseFloat(output)
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`ffprobe returned invalid duration ${JSON.stringify(output)} for ${filePath}`)
  }
  return Math.round(parsed * 1000) / 1000
}

const synthesizeOpenAi = async (
  text: string,
  outWavPath: string,
  workDir: string,
  options: { readonly apiKey: string; readonly model: string; readonly voice: string; readonly instructions: string }
): Promise<void> => {
  const response = await fetch("https://api.openai.com/v1/audio/speech", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${options.apiKey}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      model: options.model,
      voice: options.voice,
      input: text,
      response_format: "wav",
      ...(options.model.startsWith("gpt-4o") && options.instructions.length > 0
        ? { instructions: options.instructions }
        : {})
    })
  })
  if (!response.ok) {
    const body = await response.text().catch(() => "")
    throw new Error(`OpenAI TTS failed (${response.status}): ${body.slice(0, 300)}`)
  }
  const bytes = Buffer.from(await response.arrayBuffer())
  const rawPath = join(workDir, `openai-${Date.now()}-${Math.random().toString(16).slice(2)}.wav`)
  writeFileSync(rawPath, bytes)
  execFileSync(
    "ffmpeg",
    ["-y", "-loglevel", "error", "-i", rawPath, "-ar", "48000", "-ac", "1", "-c:a", "pcm_s16le", outWavPath],
    { stdio: "inherit" }
  )
}

const synthesizeMacSay = (text: string, outWavPath: string, workDir: string, voice: string): void => {
  const aiffPath = join(workDir, `say-${Date.now()}-${Math.random().toString(16).slice(2)}.aiff`)
  execFileSync("say", ["-v", voice, "-r", "185", "-o", aiffPath, text], { stdio: "inherit" })
  execFileSync(
    "ffmpeg",
    ["-y", "-loglevel", "error", "-i", aiffPath, "-ar", "48000", "-ac", "1", "-c:a", "pcm_s16le", outWavPath],
    { stdio: "inherit" }
  )
}

const synthesizeSilent = (durationSeconds: number, outWavPath: string): void => {
  execFileSync(
    "ffmpeg",
    [
      "-y",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "anullsrc=r=48000:cl=mono",
      "-t",
      durationSeconds.toFixed(3),
      "-c:a",
      "pcm_s16le",
      outWavPath
    ],
    { stdio: "inherit" }
  )
}

/**
 * Synthesizes every cue in a {@link NarrationScript}, reusing content-hashed
 * WAV clips from `options.cacheDir` whenever available.
 *
 * @since 1.0.0
 */
export const synthesizeNarration = async (
  script: NarrationScript,
  options: TtsOptions
): Promise<ReadonlyArray<SynthesizedClip>> => {
  mkdirSync(options.cacheDir, { recursive: true })
  mkdirSync(options.workDir, { recursive: true })
  const provider = resolveTtsProvider({
    provider: options.provider,
    openAiApiKey: options.openAiApiKey,
    platform: options.platform
  })
  const defaultModel = provider === "openai" ? "gpt-4o-mini-tts" : provider
  const defaultVoice = provider === "openai" ? "onyx" : provider === "say" ? "Samantha" : "silent"
  const model = options.model ?? script.model ?? defaultModel
  const voice = options.voice ?? script.voice ?? defaultVoice
  const instructions = options.instructions
    ?? script.instructions
    ?? "Clear, concise, confident software engineering narrator. Natural pace, crisp technical terms."

  const clips: Array<SynthesizedClip> = []
  for (const cue of script.cues) {
    let activeProvider: TtsProvider = provider
    let activeModel = model
    let activeVoice = voice
    let key = ttsCacheKey({
      provider: activeProvider,
      model: activeModel,
      voice: activeVoice,
      instructions,
      text: cue.text
    })
    let cachedPath = join(options.cacheDir, `${activeProvider}-${key}.wav`)
    let cacheHit = true
    if (!existsSync(cachedPath)) {
      cacheHit = false
      if (activeProvider === "openai") {
        if (!options.openAiApiKey || options.openAiApiKey.trim().length === 0) {
          throw new Error("DEMO_TTS_PROVIDER=openai requires OPENAI_API_KEY to be set on TTS cache miss")
        }
        try {
          await synthesizeOpenAi(cue.text, cachedPath, options.workDir, {
            apiKey: options.openAiApiKey,
            model: activeModel,
            voice: activeVoice,
            instructions
          })
        } catch (error) {
          if ((options.provider ?? "auto") !== "auto") throw error
          const fallback: TtsProvider = (options.platform ?? process.platform) === "darwin" ? "say" : "silent"
          process.stderr.write(
            `[smithers-demo] OpenAI TTS unavailable (${String(error)}); falling back to ${fallback}\n`
          )
          activeProvider = fallback
          activeModel = fallback
          activeVoice = fallback === "say" ? "Samantha" : "silent"
          key = ttsCacheKey({
            provider: activeProvider,
            model: activeModel,
            voice: activeVoice,
            instructions,
            text: cue.text
          })
          cachedPath = join(options.cacheDir, `${activeProvider}-${key}.wav`)
          if (existsSync(cachedPath)) {
            cacheHit = true
          } else if (activeProvider === "say") {
            synthesizeMacSay(cue.text, cachedPath, options.workDir, activeVoice)
          } else {
            synthesizeSilent(Math.max(estimateSpeakingSeconds(cue.text), cue.minDurationSeconds ?? 0), cachedPath)
          }
        }
      } else if (activeProvider === "say") {
        synthesizeMacSay(cue.text, cachedPath, options.workDir, activeVoice)
      } else {
        synthesizeSilent(Math.max(estimateSpeakingSeconds(cue.text), cue.minDurationSeconds ?? 0), cachedPath)
      }
    }
    const durationSeconds = probeAudioDuration(cachedPath)
    clips.push({
      id: cue.id,
      audioPath: cachedPath,
      durationSeconds,
      provider: activeProvider,
      cacheHit
    })
  }
  return clips
}
