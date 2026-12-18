import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync } from "node:fs"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import type { AdapterCaptureResult, AdapterContext } from "./vhs.ts"

/**
 * Contract exported by a Web UI demo script (`entry` in `demo.json` when
 * `adapter: "ui"`).
 *
 * @since 1.0.0
 */
export interface UiDemoModule {
  readonly runUiDemo: (input: {
    readonly page: unknown
    readonly context: unknown
    readonly repoRoot: string
    readonly demoDir: string
    readonly workDir: string
  }) => Promise<void>
}

/**
 * Records a live Web UI demo using Playwright Chromium `recordVideo` and
 * transcodes the captured WebM into a clean H.264 raw MP4 for the shared
 * framing, captioning, and narration pipeline.
 *
 * @since 1.0.0
 */
export const recordUiAdapter = async (ctx: AdapterContext): Promise<AdapterCaptureResult> => {
  const width = ctx.demo.ui?.viewportWidth ?? 1560
  const height = ctx.demo.ui?.viewportHeight ?? 800
  const videoDir = join(ctx.workDir, "playwright-video")
  mkdirSync(videoDir, { recursive: true })

  const scriptPath = resolve(ctx.demoDir, ctx.demo.entry)
  const mod = (await import(pathToFileURL(scriptPath).href)) as Partial<UiDemoModule>
  if (typeof mod.runUiDemo !== "function") {
    throw new Error(`UI demo entry ${scriptPath} must export async function runUiDemo({ page, context, repoRoot })`)
  }

  const { chromium } = await import("playwright")
  const browser = await chromium.launch()
  let recordedWebm: string | null = null
  try {
    const context = await browser.newContext({
      viewport: { width, height },
      colorScheme: "dark",
      recordVideo: { dir: videoDir, size: { width, height } }
    })
    const page = await context.newPage()
    const video = page.video()
    await mod.runUiDemo({
      page,
      context,
      repoRoot: ctx.repoRoot,
      demoDir: ctx.demoDir,
      workDir: ctx.workDir
    })
    await context.close()
    if (video) {
      recordedWebm = await video.path()
    }
  } finally {
    await browser.close()
  }

  if (!recordedWebm || !existsSync(recordedWebm)) {
    throw new Error(`UI demo ${ctx.demo.id} did not produce a Playwright video file`)
  }

  const rawVideoPath = join(ctx.workDir, `${ctx.demo.id}-raw.mp4`)
  execFileSync(
    "ffmpeg",
    [
      "-y",
      "-loglevel",
      "error",
      "-i",
      recordedWebm,
      "-c:v",
      "libx264",
      "-preset",
      "fast",
      "-crf",
      "18",
      "-pix_fmt",
      "yuv420p",
      "-r",
      "30",
      "-an",
      rawVideoPath
    ],
    { stdio: "inherit" }
  )

  return { rawVideoPath, alreadyFramed: false }
}
