import { execFileSync } from "node:child_process"
import { mkdirSync, writeFileSync } from "node:fs"
import { join, relative } from "node:path"
import type { CodeHighlight, DemoManifest, DemoSpec, MediaStreamInfo, ResolvedNarrationCue } from "./schema.ts"
import type { SynthesizedClip } from "./tts.ts"

/**
 * Result of inspecting a video/audio container with `ffprobe`.
 *
 * @since 1.0.0
 */
export interface ProbedMedia {
  readonly durationSeconds: number
  readonly width: number
  readonly height: number
  readonly fps: number
  readonly streams: MediaStreamInfo
}

interface FfprobeStream {
  readonly codec_type?: string
  readonly codec_name?: string
  readonly width?: number
  readonly height?: number
  readonly r_frame_rate?: string
  readonly sample_rate?: string
}

interface FfprobeJson {
  readonly format?: {
    readonly duration?: string
  }
  readonly streams?: ReadonlyArray<FfprobeStream>
}

const parseFraction = (value: string | undefined): number => {
  if (!value) return 30
  const parts = value.split("/")
  if (parts.length === 2) {
    const num = Number.parseFloat(parts[0] ?? "30")
    const den = Number.parseFloat(parts[1] ?? "1")
    if (Number.isFinite(num) && Number.isFinite(den) && den > 0) {
      return Math.round((num / den) * 100) / 100
    }
  }
  const direct = Number.parseFloat(value)
  return Number.isFinite(direct) && direct > 0 ? Math.round(direct * 100) / 100 : 30
}

/**
 * Probes an MP4/WebM/audio file via `ffprobe` and returns structured stream metadata.
 *
 * @since 1.0.0
 */
export const probeMedia = (filePath: string): ProbedMedia => {
  const raw = execFileSync(
    "ffprobe",
    ["-v", "error", "-show_format", "-show_streams", "-of", "json", filePath],
    { encoding: "utf8" }
  )
  const parsed = JSON.parse(raw) as FfprobeJson
  const durationSeconds = Math.round(Number.parseFloat(parsed.format?.duration ?? "0") * 1000) / 1000
  const streams = parsed.streams ?? []
  const video = streams.find((stream) => stream.codec_type === "video")
  const audio = streams.find((stream) => stream.codec_type === "audio")
  const sampleRateParsed = audio?.sample_rate ? Number.parseInt(audio.sample_rate, 10) : null
  return {
    durationSeconds,
    width: video?.width ?? 0,
    height: video?.height ?? 0,
    fps: parseFraction(video?.r_frame_rate),
    streams: {
      videoCodec: video?.codec_name ?? "unknown",
      audioCodec: audio?.codec_name ?? null,
      hasAudio: audio !== undefined,
      sampleRateHz: sampleRateParsed !== null && Number.isFinite(sampleRateParsed) ? sampleRateParsed : null
    }
  }
}

const formatVttTimestamp = (seconds: number): string => {
  const clamped = Math.max(0, seconds)
  const totalMs = Math.round(clamped * 1000)
  const hours = Math.floor(totalMs / 3_600_000)
  const minutes = Math.floor((totalMs % 3_600_000) / 60_000)
  const secs = Math.floor((totalMs % 60_000) / 1000)
  const ms = totalMs % 1000
  const pad2 = (n: number) => String(n).padStart(2, "0")
  const pad3 = (n: number) => String(n).padStart(3, "0")
  return `${pad2(hours)}:${pad2(minutes)}:${pad2(secs)}.${pad3(ms)}`
}

/**
 * Formats a resolved narration timeline into a valid WebVTT (`.vtt`) subtitle track.
 *
 * @since 1.0.0
 */
export const formatWebVtt = (timeline: ReadonlyArray<ResolvedNarrationCue>): string => {
  const lines: Array<string> = ["WEBVTT", ""]
  for (const cue of timeline) {
    lines.push(cue.id)
    lines.push(`${formatVttTimestamp(cue.startSeconds)} --> ${formatVttTimestamp(cue.endSeconds)}`)
    lines.push(cue.text)
    lines.push("")
  }
  return lines.join("\n")
}

const escapeHtml = (value: string): string =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("\"", "&quot;")
    .replaceAll("'", "&#39;")

const captionOverlayHtml = (input: {
  readonly title: string
  readonly lane: string
  readonly category: string
  readonly captionText: string | null
  readonly progressRatio: number
}): string => {
  const pct = Math.max(0, Math.min(100, Math.round(input.progressRatio * 1000) / 10))
  const captionBlock = input.captionText !== null
    ? `<div class="caption-wrap">
        <div class="caption-pill">${escapeHtml(input.captionText)}</div>
      </div>`
    : ""
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 1920px;
    height: 1080px;
    background: transparent;
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Display", "Inter", "Helvetica Neue", sans-serif;
    overflow: hidden;
  }
  .topbar {
    position: absolute;
    top: 16px;
    left: 140px;
    right: 140px;
    height: 44px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    color: #e6edf3;
  }
  .brand {
    display: flex;
    align-items: center;
    gap: 12px;
    font-size: 20px;
    font-weight: 600;
    letter-spacing: -0.01em;
  }
  .dot {
    width: 10px;
    height: 10px;
    border-radius: 50%;
    background: #38bdf8;
    box-shadow: 0 0 12px rgba(56, 189, 248, 0.8);
  }
  .badges {
    display: flex;
    gap: 10px;
    align-items: center;
  }
  .badge {
    font-family: "Menlo", "SF Mono", monospace;
    font-size: 14px;
    padding: 4px 12px;
    border-radius: 999px;
    border: 1px solid rgba(148, 163, 184, 0.25);
    background: rgba(15, 23, 42, 0.85);
    color: #93c5fd;
  }
  .caption-wrap {
    position: absolute;
    left: 140px;
    right: 140px;
    bottom: 42px;
    display: flex;
    justify-content: center;
  }
  .caption-pill {
    max-width: 1580px;
    padding: 18px 32px;
    border-radius: 14px;
    background: rgba(15, 19, 28, 0.94);
    border: 1px solid rgba(148, 163, 184, 0.22);
    color: #f8fafc;
    font-size: 27px;
    line-height: 1.38;
    font-weight: 500;
    text-align: center;
    box-shadow: 0 10px 30px rgba(0, 0, 0, 0.45);
  }
  .progress-track {
    position: absolute;
    left: 140px;
    right: 140px;
    bottom: 18px;
    height: 4px;
    border-radius: 999px;
    background: rgba(148, 163, 184, 0.16);
    overflow: hidden;
  }
  .progress-fill {
    width: ${pct}%;
    height: 100%;
    background: linear-gradient(90deg, #38bdf8, #818cf8);
  }
</style>
</head>
<body>
  <div class="topbar">
    <div class="brand">
      <span class="dot"></span>
      <span>${escapeHtml(input.title)}</span>
    </div>
    <div class="badges">
      <span class="badge">${escapeHtml(input.category)}</span>
      <span class="badge">${escapeHtml(input.lane)}</span>
    </div>
  </div>
  ${captionBlock}
  <div class="progress-track"><div class="progress-fill"></div></div>
</body>
</html>`
}

interface OverlaySpec {
  readonly pngPath: string
  readonly startSeconds: number
  readonly endSeconds: number
}

const renderCaptionOverlays = async (input: {
  readonly demo: DemoSpec
  readonly timeline: ReadonlyArray<ResolvedNarrationCue>
  readonly totalDurationSeconds: number
  readonly workDir: string
}): Promise<{ readonly baseChromePng: string; readonly cueOverlays: ReadonlyArray<OverlaySpec> }> => {
  const { chromium } = await import("playwright")
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } })
    const baseChromePng = join(input.workDir, "overlay-chrome.png")
    await page.setContent(
      captionOverlayHtml({
        title: input.demo.title,
        lane: input.demo.lane,
        category: input.demo.category,
        captionText: null,
        progressRatio: 0
      })
    )
    await page.screenshot({ path: baseChromePng, omitBackground: true })

    const cueOverlays: Array<OverlaySpec> = []
    for (let i = 0; i < input.timeline.length; i++) {
      const cue = input.timeline[i]
      const pngPath = join(input.workDir, `overlay-cue-${i}.png`)
      const progressRatio = input.totalDurationSeconds > 0
        ? Math.min(1, cue.endSeconds / input.totalDurationSeconds)
        : 1
      await page.setContent(
        captionOverlayHtml({
          title: input.demo.title,
          lane: input.demo.lane,
          category: input.demo.category,
          captionText: cue.text,
          progressRatio
        })
      )
      await page.screenshot({ path: pngPath, omitBackground: true })
      cueOverlays.push({
        pngPath,
        startSeconds: cue.startSeconds,
        endSeconds: cue.endSeconds
      })
    }
    return { baseChromePng, cueOverlays }
  } finally {
    await browser.close()
  }
}

/**
 * Options for final narrated media assembly and manifest generation.
 *
 * @since 1.0.0
 */
export interface AssembleMediaOptions {
  readonly repoRoot: string
  readonly demo: DemoSpec
  readonly rawVideoPath: string
  readonly alreadyFramed?: boolean
  readonly timeline: ReadonlyArray<ResolvedNarrationCue>
  readonly clips: ReadonlyArray<SynthesizedClip>
  readonly workDir: string
  readonly outDir: string
  readonly featureSrcs: ReadonlyArray<string>
  readonly codeHighlights?: ReadonlyArray<CodeHighlight>
  readonly contentHash: string
  readonly gitSha: string
}

/**
 * Mixes audio, frames video into 1920x1080 with optional burned-in captions,
 * encodes MP4 + optimized palette GIF + WebVTT + poster PNG, probes the final
 * streams, and writes `manifest.json`.
 *
 * @since 1.0.0
 */
export const assembleNarratedMedia = async (options: AssembleMediaOptions): Promise<DemoManifest> => {
  mkdirSync(options.outDir, { recursive: true })
  mkdirSync(options.workDir, { recursive: true })

  const rawProbe = probeMedia(options.rawVideoPath)
  const lastCueEnd = options.timeline.at(-1)?.endSeconds ?? 0
  const tailPadSeconds = 0.8
  const targetDuration = Math.max(rawProbe.durationSeconds, lastCueEnd + tailPadSeconds)
  const cloneExtra = Math.max(0, targetDuration - rawProbe.durationSeconds)

  // 1. Mix narration audio clips onto a single 48kHz stereo track aligned to cue startSeconds.
  const mixedAudioPath = join(options.workDir, "mixed-audio.wav")
  const clipsById = new Map(options.clips.map((clip) => [clip.id, clip]))
  const audioArgs: Array<string> = [
    "-y",
    "-loglevel",
    "error",
    "-f",
    "lavfi",
    "-t",
    targetDuration.toFixed(3),
    "-i",
    "anullsrc=r=48000:cl=mono"
  ]
  const filterParts: Array<string> = []
  const mixInputs: Array<string> = ["[0:a]"]
  let inputIndex = 1
  let hasSpokenAudio = false

  for (const cue of options.timeline) {
    const clip = clipsById.get(cue.id)
    if (!clip) continue
    if (clip.provider !== "silent") hasSpokenAudio = true
    audioArgs.push("-i", clip.audioPath)
    const delayMs = Math.max(0, Math.round(cue.startSeconds * 1000))
    filterParts.push(`[${inputIndex}:a]adelay=${delayMs}|${delayMs},aresample=48000[a${inputIndex}]`)
    mixInputs.push(`[a${inputIndex}]`)
    inputIndex++
  }

  const mixChain = `${
    mixInputs.join("")
  }amix=inputs=${mixInputs.length}:duration=first:dropout_transition=0:normalize=0`
  const normChain = hasSpokenAudio ? ",loudnorm=I=-16:TP=-1.5:LRA=11" : ""
  filterParts.push(`${mixChain}${normChain},pan=stereo|c0=c0|c1=c0[aout]`)
  audioArgs.push(
    "-filter_complex",
    filterParts.join(";"),
    "-map",
    "[aout]",
    "-t",
    targetDuration.toFixed(3),
    "-ar",
    "48000",
    "-ac",
    "2",
    "-c:a",
    "pcm_s16le",
    mixedAudioPath
  )
  execFileSync("ffmpeg", audioArgs, { stdio: "inherit" })

  // 2. Render video (frame + optional header/caption PNG overlays + mux audio -> final MP4).
  const mp4Path = join(options.outDir, `${options.demo.id}.mp4`)
  const gifPath = join(options.outDir, `${options.demo.id}.gif`)
  const vttPath = join(options.outDir, `${options.demo.id}.vtt`)
  const posterPath = join(options.outDir, `${options.demo.id}.poster.png`)
  const manifestPath = join(options.outDir, "manifest.json")

  const burnInCaptions = !options.alreadyFramed && (options.demo.captions?.burnIn ?? true)
  const videoArgs: Array<string> = ["-y", "-loglevel", "error", "-i", options.rawVideoPath, "-i", mixedAudioPath]

  const baseFilterSteps: Array<string> = []
  if (cloneExtra > 0.05) {
    baseFilterSteps.push(`tpad=stop_mode=clone:stop_duration=${cloneExtra.toFixed(3)}`)
  }
  if (options.alreadyFramed) {
    baseFilterSteps.push("scale=1920:1080:flags=lanczos", "fps=30")
  } else {
    baseFilterSteps.push(
      "scale=1640:804:force_original_aspect_ratio=decrease:flags=lanczos",
      "pad=1920:1080:(1920-iw)/2:72:color=0x0b0d12",
      "fps=30"
    )
  }

  if (burnInCaptions) {
    const overlays = await renderCaptionOverlays({
      demo: options.demo,
      timeline: options.timeline,
      totalDurationSeconds: targetDuration,
      workDir: options.workDir
    })
    const vFilters: Array<string> = [`[0:v]${baseFilterSteps.join(",")}[v0]`]
    videoArgs.push("-i", overlays.baseChromePng)
    let currentLabel = "v0"
    let imgIdx = 2
    vFilters.push(`[${currentLabel}][${imgIdx}:v]overlay=0:0[vchrome]`)
    currentLabel = "vchrome"
    imgIdx++

    for (let i = 0; i < overlays.cueOverlays.length; i++) {
      const ov = overlays.cueOverlays[i]
      videoArgs.push("-i", ov.pngPath)
      const nextLabel = `vcue${i}`
      vFilters.push(
        `[${currentLabel}][${imgIdx}:v]overlay=0:0:enable='between(t,${ov.startSeconds.toFixed(3)},${
          ov.endSeconds.toFixed(3)
        })'[${nextLabel}]`
      )
      currentLabel = nextLabel
      imgIdx++
    }
    videoArgs.push(
      "-filter_complex",
      vFilters.join(";"),
      "-map",
      `[${currentLabel}]`,
      "-map",
      "1:a"
    )
  } else {
    videoArgs.push(
      "-filter_complex",
      `[0:v]${baseFilterSteps.join(",")}[vout]`,
      "-map",
      "[vout]",
      "-map",
      "1:a"
    )
  }

  videoArgs.push(
    "-t",
    targetDuration.toFixed(3),
    "-c:v",
    "libx264",
    "-preset",
    "medium",
    "-crf",
    "20",
    "-pix_fmt",
    "yuv420p",
    "-movflags",
    "+faststart",
    "-c:a",
    "aac",
    "-b:a",
    "192k",
    "-ar",
    "48000",
    "-ac",
    "2",
    mp4Path
  )
  execFileSync("ffmpeg", videoArgs, { stdio: "inherit" })

  // 3. Emit WebVTT subtitle track.
  writeFileSync(vttPath, formatWebVtt(options.timeline), "utf8")

  // 4. Generate optimized two-pass palette GIF (12fps, 960px wide).
  const palettePath = join(options.workDir, "palette.png")
  execFileSync(
    "ffmpeg",
    [
      "-y",
      "-loglevel",
      "error",
      "-i",
      mp4Path,
      "-vf",
      "fps=12,scale=960:-1:flags=lanczos,palettegen=stats_mode=diff",
      palettePath
    ],
    { stdio: "inherit" }
  )
  execFileSync(
    "ffmpeg",
    [
      "-y",
      "-loglevel",
      "error",
      "-i",
      mp4Path,
      "-i",
      palettePath,
      "-lavfi",
      "fps=12,scale=960:-1:flags=lanczos[x];[x][1:v]paletteuse=dither=sierra2_4a",
      gifPath
    ],
    { stdio: "inherit" }
  )

  // 5. Extract crisp poster PNG at ~35% into the video.
  const posterAt = Math.min(Math.max(0.5, targetDuration * 0.35), Math.max(0.5, targetDuration - 0.5))
  execFileSync(
    "ffmpeg",
    [
      "-y",
      "-loglevel",
      "error",
      "-ss",
      posterAt.toFixed(3),
      "-i",
      mp4Path,
      "-frames:v",
      "1",
      posterPath
    ],
    { stdio: "inherit" }
  )

  // 6. Probe final MP4 and write strongly-typed manifest.json for the Company Brain Review App.
  const finalProbe = probeMedia(mp4Path)
  const toRepoRel = (absPath: string) => relative(options.repoRoot, absPath).split("\\").join("/")
  const manifest: DemoManifest = {
    schemaVersion: 1,
    id: options.demo.id,
    title: options.demo.title,
    summary: options.demo.summary,
    lane: options.demo.lane,
    category: options.demo.category,
    adapter: options.demo.adapter,
    featureSrcs: [...options.featureSrcs],
    ...(options.codeHighlights !== undefined && options.codeHighlights.length > 0
      ? { codeHighlights: [...options.codeHighlights] }
      : {}),
    narration: [...options.timeline],
    artifacts: {
      mp4: toRepoRel(mp4Path),
      gif: toRepoRel(gifPath),
      vtt: toRepoRel(vttPath),
      posterPng: toRepoRel(posterPath)
    },
    durationSeconds: finalProbe.durationSeconds,
    resolution: {
      width: finalProbe.width,
      height: finalProbe.height
    },
    fps: finalProbe.fps,
    streams: finalProbe.streams,
    generatedAt: new Date().toISOString(),
    gitSha: options.gitSha,
    contentHash: options.contentHash
  }
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8")
  return manifest
}
