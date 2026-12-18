import { execFileSync } from "node:child_process"
import { mkdirSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import type { AdapterCaptureResult, AdapterContext } from "./vhs.ts"

const quoteShell = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`

/**
 * Generates a deterministic Charmbracelet VHS tape that executes a real
 * API / SDK / MCP E2E script (TypeScript, `.mjs`, or shell) and captures
 * its live structured output cleanly at high resolution.
 *
 * @since 1.0.0
 */
export const buildApiRunnerTape = (input: {
  readonly rawVideoPath: string
  readonly command: string
  readonly banner: string
  readonly width?: number
  readonly height?: number
  readonly sleepSeconds?: number
}): string => {
  const width = input.width ?? 1560
  const height = input.height ?? 800
  const sleepSeconds = input.sleepSeconds ?? 5
  return [
    `Output ${JSON.stringify(input.rawVideoPath)}`,
    `Set Shell "zsh"`,
    `Set FontFamily "Menlo"`,
    `Set FontSize 22`,
    `Set LineHeight 1.3`,
    `Set Width ${width}`,
    `Set Height ${height}`,
    `Set Padding 28`,
    `Set Margin 0`,
    `Set WindowBar Colorful`,
    `Set Theme "Catppuccin Mocha"`,
    `Set TypingSpeed 22ms`,
    `Hide`,
    `Type "setopt INTERACTIVE_COMMENTS && export PS1='$ ' && clear"`,
    `Enter`,
    `Sleep 300ms`,
    `Show`,
    `Type ${JSON.stringify(`# ${input.banner}`)}`,
    `Enter`,
    `Sleep 500ms`,
    `Type ${JSON.stringify(input.command)}`,
    `Enter`,
    `Sleep ${sleepSeconds}s`
  ].join("\n")
}

/**
 * Executes a real API/SDK/MCP E2E script inside an isolated terminal capture
 * via VHS so callers get live formatted HTTP/JSON/SDK output in MP4 + GIF.
 *
 * @since 1.0.0
 */
export const recordApiAdapter = async (ctx: AdapterContext): Promise<AdapterCaptureResult> => {
  const workFixture = join(ctx.workDir, "api-work")
  mkdirSync(workFixture, { recursive: true })
  const entryPath = resolve(ctx.demoDir, ctx.demo.entry)
  const rawVideoPath = join(ctx.workDir, `${ctx.demo.id}-raw.mp4`)

  const defaultCommand = entryPath.endsWith(".ts")
    ? `node --experimental-strip-types ${quoteShell(entryPath)}`
    : entryPath.endsWith(".mjs") || entryPath.endsWith(".js")
    ? `node ${quoteShell(entryPath)}`
    : `sh ${quoteShell(entryPath)}`

  const command = ctx.demo.api?.command ?? defaultCommand
  const banner = ctx.demo.api?.banner ?? ctx.demo.title

  const tapePath = join(ctx.workDir, "api.tape")
  writeFileSync(
    tapePath,
    buildApiRunnerTape({
      rawVideoPath,
      command,
      banner,
      width: ctx.demo.vhs?.width,
      height: ctx.demo.vhs?.height,
      sleepSeconds: ctx.demo.api?.sleepSeconds
    }),
    "utf8"
  )

  execFileSync("vhs", [tapePath], {
    cwd: ctx.repoRoot,
    stdio: "inherit",
    env: {
      ...process.env,
      PATH: `/opt/homebrew/bin:/usr/local/bin:${process.env["PATH"] ?? "/usr/bin:/bin"}`,
      REPO_ROOT: ctx.repoRoot,
      DEMO_WORK_DIR: workFixture
    }
  })

  return { rawVideoPath, alreadyFramed: false }
}
