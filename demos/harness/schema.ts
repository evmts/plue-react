import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"

/**
 * High-level review category used by the Company Brain Release Review App.
 *
 * @since 1.0.0
 */
export type DemoCategory = "funnel" | "code-walkthrough" | "cli" | "ui" | "api"

/**
 * First-class recorder adapter supported by the Smithers demo harness.
 *
 * @since 1.0.0
 */
export type DemoAdapter = "vhs" | "ui" | "api" | "code-walkthrough"

/**
 * TTS synthesis backend selected at record time.
 *
 * @since 1.0.0
 */
export type TtsProvider = "openai" | "say" | "silent"

/**
 * Single timed voiceover cue declared in `narration.json`.
 *
 * @since 1.0.0
 */
export interface NarrationCue {
  readonly id: string
  readonly atSeconds: number
  readonly text: string
  readonly minDurationSeconds?: number
}

/**
 * Declarative narration script (`narration.json`) stored beside each demo.
 *
 * @since 1.0.0
 */
export interface NarrationScript {
  readonly voice?: string
  readonly model?: string
  readonly instructions?: string
  readonly cues: ReadonlyArray<NarrationCue>
}

/**
 * Resolved narration segment after TTS synthesis and anti-overlap alignment.
 *
 * @since 1.0.0
 */
export interface ResolvedNarrationCue {
  readonly id: string
  readonly startSeconds: number
  readonly endSeconds: number
  readonly durationSeconds: number
  readonly text: string
  readonly ttsProvider: TtsProvider
}

/**
 * High-signal code highlight reference exported into `manifest.json` for the Review App.
 *
 * @since 1.0.0
 */
export interface CodeHighlight {
  readonly file: string
  readonly startLine: number
  readonly endLine: number
  readonly title: string
}

/**
 * Single slide/beat inside a `walkthrough.json` code-reading video specification.
 *
 * @since 1.0.0
 */
export interface CodeWalkthroughStep {
  readonly id: string
  readonly cueId?: string
  readonly file: string
  readonly startLine: number
  readonly endLine: number
  readonly contextLines?: number
  readonly title: string
  readonly subtitle?: string
  readonly badge?: string
  readonly what: string
  readonly why: string
}

/**
 * Declarative code-walkthrough definition (`walkthrough.json`).
 *
 * @since 1.0.0
 */
export interface CodeWalkthroughSpec {
  readonly steps: ReadonlyArray<CodeWalkthroughStep>
}

/**
 * Declarative per-demo configuration (`demo.json`).
 *
 * @since 1.0.0
 */
export interface DemoSpec {
  readonly id: string
  readonly title: string
  readonly summary: string
  readonly lane: string
  readonly category: DemoCategory
  readonly adapter: DemoAdapter
  readonly entry: string
  readonly narration: string
  readonly featureSrcs: ReadonlyArray<string>
  readonly setupScript?: string
  readonly vhs?: {
    readonly width?: number
    readonly height?: number
  }
  readonly ui?: {
    readonly viewportWidth?: number
    readonly viewportHeight?: number
  }
  readonly api?: {
    readonly command?: string
    readonly banner?: string
    readonly shellPrompt?: string
    readonly sleepSeconds?: number
  }
  readonly captions?: {
    readonly burnIn?: boolean
  }
}

/**
 * Media stream verification metadata captured from `ffprobe`.
 *
 * @since 1.0.0
 */
export interface MediaStreamInfo {
  readonly videoCodec: string
  readonly audioCodec: string | null
  readonly hasAudio: boolean
  readonly sampleRateHz: number | null
}

/**
 * Output artifact paths relative to the repository root.
 *
 * @since 1.0.0
 */
export interface DemoArtifacts {
  readonly mp4: string
  readonly gif: string
  readonly vtt: string
  readonly posterPng: string
}

/**
 * Strongly-typed `manifest.json` emitted by every recorded demo and consumed
 * directly by the Company Brain Release Review App.
 *
 * @since 1.0.0
 */
export interface DemoManifest {
  readonly schemaVersion: 1
  readonly id: string
  readonly title: string
  readonly summary: string
  readonly lane: string
  readonly category: DemoCategory
  readonly adapter: DemoAdapter
  readonly featureSrcs: ReadonlyArray<string>
  readonly codeHighlights?: ReadonlyArray<CodeHighlight>
  readonly narration: ReadonlyArray<ResolvedNarrationCue>
  readonly artifacts: DemoArtifacts
  readonly durationSeconds: number
  readonly resolution: {
    readonly width: number
    readonly height: number
  }
  readonly fps: number
  readonly streams: MediaStreamInfo
  readonly generatedAt: string
  readonly gitSha: string
  readonly contentHash: string
}

/**
 * Aggregated `catalog.json` compiled from all demo `manifest.json` files
 * for the Company Brain Release Review App.
 *
 * @since 1.0.0
 */
export interface DemoCatalog {
  readonly schemaVersion: 1
  readonly generatedAt: string
  readonly gitSha: string
  readonly totalDemos: number
  readonly byCategory: Readonly<Record<DemoCategory, number>>
  readonly byAdapter: Readonly<Record<DemoAdapter, number>>
  readonly demos: ReadonlyArray<DemoManifest>
}

const VALID_CATEGORIES = new Set<DemoCategory>(["funnel", "code-walkthrough", "cli", "ui", "api"])
const VALID_ADAPTERS = new Set<DemoAdapter>(["vhs", "ui", "api", "code-walkthrough"])

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const requireNonEmptyString = (obj: Record<string, unknown>, key: string, context: string): string => {
  const value = obj[key]
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${context}: "${key}" must be a non-empty string`)
  }
  return value
}

const requireNumber = (obj: Record<string, unknown>, key: string, context: string): number => {
  const value = obj[key]
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error(`${context}: "${key}" must be a non-negative finite number`)
  }
  return value
}

/**
 * Parses and validates a `demo.json` specification.
 *
 * @since 1.0.0
 */
export const parseDemoSpec = (raw: unknown, source = "demo.json"): DemoSpec => {
  if (!isRecord(raw)) throw new Error(`${source}: expected a JSON object`)
  const id = requireNonEmptyString(raw, "id", source)
  if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) {
    throw new Error(`${source}: "id" must be lowercase kebab-case (received ${JSON.stringify(id)})`)
  }
  const title = requireNonEmptyString(raw, "title", source)
  const summary = requireNonEmptyString(raw, "summary", source)
  const lane = requireNonEmptyString(raw, "lane", source)
  const category = requireNonEmptyString(raw, "category", source) as DemoCategory
  if (!VALID_CATEGORIES.has(category)) {
    throw new Error(`${source}: invalid category ${JSON.stringify(category)}`)
  }
  const adapter = requireNonEmptyString(raw, "adapter", source) as DemoAdapter
  if (!VALID_ADAPTERS.has(adapter)) {
    throw new Error(`${source}: invalid adapter ${JSON.stringify(adapter)}`)
  }
  const entry = requireNonEmptyString(raw, "entry", source)
  const narration = requireNonEmptyString(raw, "narration", source)
  const featureSrcsRaw = raw["featureSrcs"]
  if (!Array.isArray(featureSrcsRaw) || featureSrcsRaw.length === 0) {
    throw new Error(`${source}: "featureSrcs" must be a non-empty array of repo-relative paths or globs`)
  }
  const featureSrcs = featureSrcsRaw.map((item, idx) => {
    if (typeof item !== "string" || item.trim().length === 0) {
      throw new Error(`${source}: featureSrcs[${idx}] must be a non-empty string`)
    }
    return item
  })
  const setupScript = typeof raw["setupScript"] === "string" ? raw["setupScript"] : undefined
  const vhs = isRecord(raw["vhs"])
    ? {
      width: typeof raw["vhs"]["width"] === "number" ? raw["vhs"]["width"] : undefined,
      height: typeof raw["vhs"]["height"] === "number" ? raw["vhs"]["height"] : undefined
    }
    : undefined
  const ui = isRecord(raw["ui"])
    ? {
      viewportWidth: typeof raw["ui"]["viewportWidth"] === "number" ? raw["ui"]["viewportWidth"] : undefined,
      viewportHeight: typeof raw["ui"]["viewportHeight"] === "number" ? raw["ui"]["viewportHeight"] : undefined
    }
    : undefined
  const api = isRecord(raw["api"])
    ? {
      command: typeof raw["api"]["command"] === "string" ? raw["api"]["command"] : undefined,
      banner: typeof raw["api"]["banner"] === "string" ? raw["api"]["banner"] : undefined,
      shellPrompt: typeof raw["api"]["shellPrompt"] === "string" ? raw["api"]["shellPrompt"] : undefined,
      sleepSeconds: typeof raw["api"]["sleepSeconds"] === "number" ? raw["api"]["sleepSeconds"] : undefined
    }
    : undefined
  const captions = isRecord(raw["captions"])
    ? {
      burnIn: typeof raw["captions"]["burnIn"] === "boolean" ? raw["captions"]["burnIn"] : undefined
    }
    : undefined
  return {
    id,
    title,
    summary,
    lane,
    category,
    adapter,
    entry,
    narration,
    featureSrcs,
    ...(setupScript !== undefined ? { setupScript } : {}),
    ...(vhs !== undefined ? { vhs } : {}),
    ...(ui !== undefined ? { ui } : {}),
    ...(api !== undefined ? { api } : {}),
    ...(captions !== undefined ? { captions } : {})
  }
}

/**
 * Parses and validates a `narration.json` script.
 *
 * @since 1.0.0
 */
export const parseNarrationScript = (raw: unknown, source = "narration.json"): NarrationScript => {
  if (!isRecord(raw)) throw new Error(`${source}: expected a JSON object`)
  const cuesRaw = raw["cues"]
  if (!Array.isArray(cuesRaw) || cuesRaw.length === 0) {
    throw new Error(`${source}: "cues" must be a non-empty array`)
  }
  const seen = new Set<string>()
  const cues: Array<NarrationCue> = cuesRaw.map((item, idx) => {
    const ctx = `${source}.cues[${idx}]`
    if (!isRecord(item)) throw new Error(`${ctx}: expected an object`)
    const id = requireNonEmptyString(item, "id", ctx)
    if (seen.has(id)) throw new Error(`${ctx}: duplicate cue id ${JSON.stringify(id)}`)
    seen.add(id)
    const atSeconds = requireNumber(item, "atSeconds", ctx)
    const text = requireNonEmptyString(item, "text", ctx)
    const minDurationSeconds = item["minDurationSeconds"] !== undefined
      ? requireNumber(item, "minDurationSeconds", ctx)
      : undefined
    return {
      id,
      atSeconds,
      text,
      ...(minDurationSeconds !== undefined ? { minDurationSeconds } : {})
    }
  })
  return {
    ...(typeof raw["voice"] === "string" ? { voice: raw["voice"] } : {}),
    ...(typeof raw["model"] === "string" ? { model: raw["model"] } : {}),
    ...(typeof raw["instructions"] === "string" ? { instructions: raw["instructions"] } : {}),
    cues
  }
}

/**
 * Parses and validates a `walkthrough.json` code-walkthrough spec.
 *
 * @since 1.0.0
 */
export const parseWalkthroughSpec = (raw: unknown, source = "walkthrough.json"): CodeWalkthroughSpec => {
  if (!isRecord(raw)) throw new Error(`${source}: expected a JSON object`)
  const stepsRaw = raw["steps"]
  if (!Array.isArray(stepsRaw) || stepsRaw.length === 0) {
    throw new Error(`${source}: "steps" must be a non-empty array`)
  }
  const steps: Array<CodeWalkthroughStep> = stepsRaw.map((item, idx) => {
    const ctx = `${source}.steps[${idx}]`
    if (!isRecord(item)) throw new Error(`${ctx}: expected an object`)
    const id = requireNonEmptyString(item, "id", ctx)
    const file = requireNonEmptyString(item, "file", ctx)
    const startLine = requireNumber(item, "startLine", ctx)
    const endLine = requireNumber(item, "endLine", ctx)
    if (startLine < 1 || endLine < startLine) {
      throw new Error(`${ctx}: invalid line range ${startLine}-${endLine}`)
    }
    const title = requireNonEmptyString(item, "title", ctx)
    const what = requireNonEmptyString(item, "what", ctx)
    const why = requireNonEmptyString(item, "why", ctx)
    return {
      id,
      ...(typeof item["cueId"] === "string" ? { cueId: item["cueId"] } : {}),
      file,
      startLine,
      endLine,
      ...(typeof item["contextLines"] === "number" ? { contextLines: item["contextLines"] } : {}),
      title,
      ...(typeof item["subtitle"] === "string" ? { subtitle: item["subtitle"] } : {}),
      ...(typeof item["badge"] === "string" ? { badge: item["badge"] } : {}),
      what,
      why
    }
  })
  return { steps }
}

/**
 * Computes a deterministic SHA-256 content hash over the demo spec, narration,
 * entry files, and every concrete existing feature source file so the Review
 * App can immediately detect staleness against `main`.
 *
 * @since 1.0.0
 */
export const computeDemoContentHash = (
  repoRoot: string,
  files: ReadonlyArray<string>,
  extraTokens: ReadonlyArray<string> = []
): string => {
  const hash = createHash("sha256")
  const sorted = [...new Set(files)].sort()
  for (const relPath of sorted) {
    const absPath = resolve(repoRoot, relPath)
    hash.update(`file:${relPath}\0`)
    if (existsSync(absPath)) {
      hash.update(readFileSync(absPath))
    } else {
      hash.update("<glob-or-missing>")
    }
    hash.update("\0")
  }
  for (const token of extraTokens) {
    hash.update(`meta:${token}\0`)
  }
  return hash.digest("hex").slice(0, 16)
}
