import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { recordApiAdapter } from "./adapters/api.ts"
import { recordCodeWalkthroughAdapter } from "./adapters/code-walkthrough.ts"
import { recordUiAdapter } from "./adapters/ui.ts"
import { type AdapterContext, recordVhsAdapter } from "./adapters/vhs.ts"
import { assembleNarratedMedia } from "./media.ts"
import { type CodeHighlight, computeDemoContentHash, parseDemoSpec, parseNarrationScript } from "./schema.ts"
import { alignNarrationTimeline, synthesizeNarration } from "./tts.ts"

const resolveRepoRoot = (): string => resolve(import.meta.dirname, "../..")

const readGitSha = (repoRoot: string): string => {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim()
  } catch {
    return "unknown"
  }
}

const parseDemoIdArg = (argv: ReadonlyArray<string>): string => {
  const idx = argv.indexOf("--demo")
  const value = idx >= 0 ? argv[idx + 1] : undefined
  if (!value || value.startsWith("-")) {
    throw new Error("Usage: node --experimental-strip-types demos/harness/record.ts --demo <id>")
  }
  return value
}

const main = async (): Promise<void> => {
  const demoId = parseDemoIdArg(process.argv.slice(2))
  const repoRoot = resolveRepoRoot()
  const demoDir = resolve(repoRoot, "demos/features", demoId)
  const outDir = resolve(repoRoot, "demos/out", demoId)

  const demoJsonPath = join(demoDir, "demo.json")
  const demo = parseDemoSpec(JSON.parse(readFileSync(demoJsonPath, "utf8")), demoJsonPath)
  if (demo.id !== demoId) {
    throw new Error(`Demo directory "${demoId}" does not match demo.json id "${demo.id}"`)
  }

  const narrationPath = resolve(demoDir, demo.narration)
  const narrationScript = parseNarrationScript(JSON.parse(readFileSync(narrationPath, "utf8")), narrationPath)

  const workDir = mkdtempSync(join(tmpdir(), `smithers-demo-${demo.id}-`))
  const cacheDir = process.env["DEMO_TTS_CACHE_DIR"]
    ? resolve(repoRoot, process.env["DEMO_TTS_CACHE_DIR"])
    : resolve(repoRoot, ".flows/tools/demo-tts")

  try {
    // 1. Synthesize voiceover clips (content-hashed) and align cue timeline.
    const clips = await synthesizeNarration(narrationScript, {
      cacheDir,
      workDir: join(workDir, "tts"),
      provider: (process.env["DEMO_TTS_PROVIDER"] as "auto" | "openai" | "say" | "silent" | undefined) ?? "auto",
      openAiApiKey: process.env["OPENAI_API_KEY"],
      model: process.env["DEMO_TTS_MODEL"],
      voice: process.env["DEMO_TTS_VOICE"]
    })
    const durationsById = new Map(clips.map((clip) => [clip.id, clip.durationSeconds]))
    const providersById = new Map(clips.map((clip) => [clip.id, clip.provider]))
    const timeline = alignNarrationTimeline(narrationScript.cues, durationsById, providersById)

    // 2. Capture raw visual footage through the declared adapter.
    const adapterCtx: AdapterContext = { repoRoot, demoDir, workDir, demo }
    let rawVideoPath: string
    let alreadyFramed = false
    let codeHighlights: ReadonlyArray<CodeHighlight> | undefined

    if (demo.adapter === "vhs") {
      const result = await recordVhsAdapter(adapterCtx)
      rawVideoPath = result.rawVideoPath
      alreadyFramed = result.alreadyFramed ?? false
    } else if (demo.adapter === "ui") {
      const result = await recordUiAdapter(adapterCtx)
      rawVideoPath = result.rawVideoPath
      alreadyFramed = result.alreadyFramed ?? false
    } else if (demo.adapter === "api") {
      const result = await recordApiAdapter(adapterCtx)
      rawVideoPath = result.rawVideoPath
      alreadyFramed = result.alreadyFramed ?? false
    } else {
      const result = await recordCodeWalkthroughAdapter(adapterCtx, timeline)
      rawVideoPath = result.rawVideoPath
      alreadyFramed = result.alreadyFramed ?? true
      codeHighlights = result.codeHighlights
    }

    // 3. Compute deterministic content hash for freshness checks in the Review App.
    const hashFiles: Array<string> = [
      `demos/features/${demo.id}/demo.json`,
      `demos/features/${demo.id}/${demo.narration}`,
      `demos/features/${demo.id}/${demo.entry}`,
      ...demo.featureSrcs
    ]
    if (demo.setupScript) {
      hashFiles.push(`demos/features/${demo.id}/${demo.setupScript}`)
    }
    if (codeHighlights) {
      for (const highlight of codeHighlights) {
        hashFiles.push(highlight.file)
      }
    }
    const contentHash = computeDemoContentHash(repoRoot, hashFiles, [
      demo.adapter,
      clips[0]?.provider ?? "silent"
    ])
    const gitSha = readGitSha(repoRoot)

    // 4. Mix audio, burn in optional captions, emit MP4 + GIF + VTT + poster PNG + manifest.json.
    const manifest = await assembleNarratedMedia({
      repoRoot,
      demo,
      rawVideoPath,
      alreadyFramed,
      timeline,
      clips,
      workDir: join(workDir, "media"),
      outDir,
      featureSrcs: demo.featureSrcs,
      codeHighlights,
      contentHash,
      gitSha
    })

    process.stdout.write(
      `[smithers-demo] ${manifest.id}: ${manifest.durationSeconds}s `
        + `${manifest.resolution.width}x${manifest.resolution.height} `
        + `(${manifest.streams.videoCodec}/${manifest.streams.audioCodec ?? "none"}) -> ${manifest.artifacts.mp4}\n`
    )
  } finally {
    if (process.env["DEMO_KEEP_TEMP"] !== "1") {
      rmSync(workDir, { recursive: true, force: true })
    }
  }
}

await main()
