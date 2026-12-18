import { execFileSync } from "node:child_process"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import type { DemoSpec } from "../schema.ts"

/**
 * Shared execution context handed to every recorder adapter.
 *
 * @since 1.0.0
 */
export interface AdapterContext {
  readonly repoRoot: string
  readonly demoDir: string
  readonly workDir: string
  readonly demo: DemoSpec
}

/**
 * Result produced by a recorder adapter before audio muxing and final assembly.
 *
 * @since 1.0.0
 */
export interface AdapterCaptureResult {
  readonly rawVideoPath: string
  readonly alreadyFramed?: boolean
}

const renderTapeTemplate = (template: string, vars: Readonly<Record<string, string>>): string => {
  let rendered = template
  for (const [key, value] of Object.entries(vars)) {
    rendered = rendered.replaceAll(`{{${key}}}`, value)
  }
  return rendered
}

/**
 * Runs a Charmbracelet `vhs` tape against the real built CLI inside an isolated
 * deterministic temporary fixture workspace, outputting a raw high-res MP4.
 *
 * @since 1.0.0
 */
export const recordVhsAdapter = async (ctx: AdapterContext): Promise<AdapterCaptureResult> => {
  const fixtureDir = join(ctx.workDir, "fixture")
  mkdirSync(fixtureDir, { recursive: true })

  let effectiveFixtureDir = fixtureDir
  if (ctx.demo.setupScript !== undefined) {
    const setupPath = resolve(ctx.demoDir, ctx.demo.setupScript)
    const stdout = execFileSync(process.execPath, [setupPath, fixtureDir, ctx.repoRoot], {
      cwd: ctx.repoRoot,
      encoding: "utf8",
      env: { ...process.env, REPO_ROOT: ctx.repoRoot, FIXTURE_DIR: fixtureDir }
    }).trim()
    if (stdout.length > 0) {
      effectiveFixtureDir = stdout.split(/\r?\n/).at(-1) ?? fixtureDir
    }
  }

  const rawVideoPath = join(ctx.workDir, `${ctx.demo.id}-raw.mp4`)
  const tapeTemplate = readFileSync(resolve(ctx.demoDir, ctx.demo.entry), "utf8")
  const expandedTape = renderTapeTemplate(tapeTemplate, {
    REPO_ROOT: ctx.repoRoot,
    DEMO_DIR: ctx.demoDir,
    FIXTURE_DIR: effectiveFixtureDir,
    RAW_VIDEO: rawVideoPath,
    SMITHERS_CI: resolve(ctx.repoRoot, "packages/ci/bin/smithers-ci.mjs"),
    SMTHRS: resolve(ctx.repoRoot, "node_modules/.bin/smthrs"),
    NODE_BIN: process.execPath
  })

  const renderedTapePath = join(ctx.workDir, "rendered.tape")
  mkdirSync(dirname(rawVideoPath), { recursive: true })
  writeFileSync(renderedTapePath, expandedTape, "utf8")

  const fixtureBinDir = join(dirname(effectiveFixtureDir), "bin")
  execFileSync("vhs", [renderedTapePath], {
    cwd: effectiveFixtureDir,
    stdio: "inherit",
    env: {
      ...process.env,
      PATH: `${fixtureBinDir}:/opt/homebrew/bin:/usr/local/bin:${process.env["PATH"] ?? "/usr/bin:/bin"}`,
      REPO_ROOT: ctx.repoRoot,
      FIXTURE_DIR: effectiveFixtureDir,
      NO_UPDATE_NOTIFIER: "1"
    }
  })

  return { rawVideoPath, alreadyFramed: false }
}
