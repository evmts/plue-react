import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdirSync, writeFileSync } from "node:fs"
import { totalmem } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { loadCorpus100 } from "./aggregate.ts"
import { buildCustomerOnboardingPrompt, type EvaluatorAgent } from "./prompt.ts"
import {
  CI_TIERS,
  type CiTier,
  type CorpusRepo,
  type CustomerEvalReport,
  type CustomerOnboardingCorpus,
  validateScorecard,
  WAVE_NUMBERS,
  type WaveNumber
} from "./schema.ts"

export const RUNNER_BACKENDS = ["cfbox", "mbp-codex", "dry-run", "local"] as const
export type RunnerBackend = (typeof RUNNER_BACKENDS)[number]

/** Hosts with <= 16 GiB RAM are blocked from running heavy local waves directly. */
export const LOCAL_HEAVY_RAM_LIMIT_BYTES = 16 * 1024 * 1024 * 1024
export const DEFAULT_MBP_HOST = "williams-macbook-pro-2.tailb2be76.ts.net"

const FORBIDDEN_HOST_PATTERN = /(^|\b)(nyc-01|nyc-02|64\.34\.80\.163|160\.202\.128\.229)(\b|$)/i
const LOCALHOST_PATTERN = /^(localhost|127\.0\.0\.1|::1)$/i
const FORBIDDEN_REPO_PATTERN = /eliza/i

export interface RunnerOptions {
  readonly wave?: WaveNumber
  readonly tier?: CiTier
  readonly backend: RunnerBackend
  readonly concurrency: number
  readonly evaluatorAgent: EvaluatorAgent
  readonly mbpHost: string
  readonly outDir?: string
  readonly commitsToMeasure: number
  readonly smithersCiPackage: string
  readonly totalMemoryBytes?: number
}

export interface HostResourceGuardResult {
  readonly allowed: boolean
  readonly hostMemoryGiB: number
  readonly delegated: boolean
  readonly reason: string
}

export interface RepoDispatchTask {
  readonly repo: string
  readonly wave: WaveNumber
  readonly ciTier: CiTier
  readonly backend: RunnerBackend
  readonly evaluatorAgent: EvaluatorAgent
  readonly prompt: string
  readonly promptSha256: string
  readonly command: ReadonlyArray<string>
}

export interface WaveExecutionPlan {
  readonly backend: RunnerBackend
  readonly wave?: WaveNumber
  readonly tier?: CiTier
  readonly concurrency: number
  readonly selectedCount: number
  readonly batchCount: number
  readonly hostGuard: HostResourceGuardResult
  readonly tasks: ReadonlyArray<RepoDispatchTask>
}

export interface RepoExecutionOutcome {
  readonly repo: string
  readonly wave: WaveNumber
  readonly status: "dry-run" | "ok" | "error"
  readonly exitCode: number
  readonly report?: CustomerEvalReport
  readonly validationErrors?: ReadonlyArray<string>
  readonly error?: string
}

export interface WaveExecutionResult {
  readonly plan: WaveExecutionPlan
  readonly outcomes: ReadonlyArray<RepoExecutionOutcome>
  readonly okCount: number
  readonly errorCount: number
}

const isWaveNumber = (value: number): value is WaveNumber =>
  Number.isInteger(value) && (WAVE_NUMBERS as ReadonlyArray<number>).includes(value)

const isCiTier = (value: string): value is CiTier => (CI_TIERS as ReadonlyArray<string>).includes(value)

const isRunnerBackend = (value: string): value is RunnerBackend =>
  (RUNNER_BACKENDS as ReadonlyArray<string>).includes(value)

/**
 * Explicitly refuses running heavy eval waves locally on <= 16 GiB RAM hosts
 * unless running in `--backend dry-run` or delegated to Cloudflare Sandbox (`cfbox`)
 * or the remote MacBook Pro (`mbp-codex`). Also blocks decommissioned Latitude hosts.
 */
export const checkHostResourceGuard = (options: {
  readonly backend: RunnerBackend
  readonly mbpHost: string
  readonly repoCount: number
  readonly totalMemoryBytes?: number
}): HostResourceGuardResult => {
  const bytes = options.totalMemoryBytes ?? totalmem()
  const hostMemoryGiB = Math.round((bytes / (1024 * 1024 * 1024)) * 10) / 10

  if (options.backend === "mbp-codex" && FORBIDDEN_HOST_PATTERN.test(options.mbpHost)) {
    return {
      allowed: false,
      hostMemoryGiB,
      delegated: false,
      reason:
        `Refused forbidden decommissioned Latitude host "${options.mbpHost}". Use "${DEFAULT_MBP_HOST}" or --backend cfbox.`
    }
  }

  if (options.backend === "dry-run") {
    return {
      allowed: true,
      hostMemoryGiB,
      delegated: false,
      reason: "dry-run mode allowed on any host (no sandboxes or builds executed)"
    }
  }

  if (options.backend === "cfbox") {
    return {
      allowed: true,
      hostMemoryGiB,
      delegated: true,
      reason: "delegated to isolated Cloudflare Sandboxes (cfbox)"
    }
  }

  if (options.backend === "mbp-codex") {
    if (LOCALHOST_PATTERN.test(options.mbpHost) && bytes <= LOCAL_HEAVY_RAM_LIMIT_BYTES) {
      return {
        allowed: false,
        hostMemoryGiB,
        delegated: false,
        reason:
          `Refused local mbp-codex target "${options.mbpHost}" on ${hostMemoryGiB} GiB RAM host (<= 16 GiB). Delegate to "${DEFAULT_MBP_HOST}", use --backend cfbox, or pass --backend dry-run.`
      }
    }
    return {
      allowed: true,
      hostMemoryGiB,
      delegated: true,
      reason: `delegated to MacBook Pro host "${options.mbpHost}"`
    }
  }

  // `local` execution on <= 16 GiB RAM hosts is strictly refused.
  if (bytes <= LOCAL_HEAVY_RAM_LIMIT_BYTES) {
    return {
      allowed: false,
      hostMemoryGiB,
      delegated: false,
      reason:
        `Refused to run heavy wave (${options.repoCount} repos) locally on ${hostMemoryGiB} GiB RAM host (<= 16 GiB limit). Use --backend cfbox, --backend mbp-codex, or --backend dry-run.`
    }
  }

  return {
    allowed: true,
    hostMemoryGiB,
    delegated: false,
    reason: `local execution allowed on ${hostMemoryGiB} GiB RAM host (> 16 GiB)`
  }
}

export const selectReposForRun = (
  corpus: CustomerOnboardingCorpus,
  filter: { readonly wave?: WaveNumber; readonly tier?: CiTier }
): ReadonlyArray<CorpusRepo> => {
  const selected = corpus.repos.filter((entry) => {
    if (filter.wave !== undefined && entry.wave !== filter.wave) return false
    if (filter.tier !== undefined && entry.ciTier !== filter.tier) return false
    return true
  })

  for (const entry of selected) {
    if (FORBIDDEN_REPO_PATTERN.test(entry.repo)) {
      throw new Error(`Security refusal: forbidden repo "${entry.repo}" cannot be scheduled`)
    }
  }

  if (selected.length === 0) {
    throw new Error(
      `No repositories matched filters (wave=${String(filter.wave ?? "any")}, tier=${String(filter.tier ?? "any")})`
    )
  }

  return selected
}

const buildBackendCommand = (
  repo: CorpusRepo,
  options: RunnerOptions,
  promptSha256: string
): ReadonlyArray<string> => {
  const safeSlug = repo.repo.replace(/[^A-Za-z0-9_.-]/g, "_")
  switch (options.backend) {
    case "cfbox":
      return [
        "ssh",
        "-o",
        "BatchMode=yes",
        options.mbpHost,
        "~/.vibe-orch/bin/cfbox",
        "run",
        "--name",
        `eval-w${repo.wave}-${safeSlug}-${promptSha256.slice(0, 8)}`,
        "--env",
        `EVAL_REPO=${repo.repo}`,
        "--env",
        `EVAL_AGENT=${options.evaluatorAgent}`
      ]
    case "mbp-codex":
      return [
        "ssh",
        "-o",
        "BatchMode=yes",
        options.mbpHost,
        "codex-rr",
        "exec",
        "--sandbox",
        "workspace-write",
        "--json",
        "-"
      ]
    case "local":
      return [
        "codex",
        "exec",
        "--sandbox",
        "workspace-write",
        "--json",
        "-"
      ]
    case "dry-run":
      return [
        "dry-run",
        `repo=${repo.repo}`,
        `wave=${repo.wave}`,
        `tier=${repo.ciTier}`,
        `agent=${options.evaluatorAgent}`
      ]
  }
}

export const planWaveExecution = (
  corpus: CustomerOnboardingCorpus,
  options: RunnerOptions
): WaveExecutionPlan => {
  if (!Number.isInteger(options.concurrency) || options.concurrency < 1) {
    throw new Error(`--concurrency must be a positive integer, received ${String(options.concurrency)}`)
  }

  const selected = selectReposForRun(corpus, {
    ...(options.wave === undefined ? {} : { wave: options.wave }),
    ...(options.tier === undefined ? {} : { tier: options.tier })
  })

  const hostGuard = checkHostResourceGuard({
    backend: options.backend,
    mbpHost: options.mbpHost,
    repoCount: selected.length,
    ...(options.totalMemoryBytes === undefined ? {} : { totalMemoryBytes: options.totalMemoryBytes })
  })

  if (!hostGuard.allowed) {
    throw new Error(hostGuard.reason)
  }

  const tasks: Array<RepoDispatchTask> = selected.map((repo) => {
    const prompt = buildCustomerOnboardingPrompt(repo, {
      evaluatorAgent: options.evaluatorAgent,
      commitsToMeasure: options.commitsToMeasure,
      smithersCiPackage: options.smithersCiPackage
    })
    const promptSha256 = createHash("sha256").update(prompt).digest("hex")
    const command = buildBackendCommand(repo, options, promptSha256)
    return {
      repo: repo.repo,
      wave: repo.wave,
      ciTier: repo.ciTier,
      backend: options.backend,
      evaluatorAgent: options.evaluatorAgent,
      prompt,
      promptSha256,
      command
    }
  })

  return {
    backend: options.backend,
    ...(options.wave === undefined ? {} : { wave: options.wave }),
    ...(options.tier === undefined ? {} : { tier: options.tier }),
    concurrency: options.concurrency,
    selectedCount: tasks.length,
    batchCount: Math.ceil(tasks.length / options.concurrency),
    hostGuard,
    tasks
  }
}

const runSubprocessTask = (task: RepoDispatchTask): Promise<RepoExecutionOutcome> =>
  new Promise((resolveOutcome) => {
    const [bin, ...args] = task.command
    if (bin === undefined) {
      resolveOutcome({
        repo: task.repo,
        wave: task.wave,
        status: "error",
        exitCode: 1,
        error: "Empty dispatch command"
      })
      return
    }

    const child = spawn(bin, args, { stdio: ["pipe", "pipe", "pipe"] })
    let stdout = ""
    let stderr = ""

    child.stdout.setEncoding("utf8")
    child.stderr.setEncoding("utf8")
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk
    })
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk
    })

    child.on("error", (err: Error) => {
      resolveOutcome({
        repo: task.repo,
        wave: task.wave,
        status: "error",
        exitCode: 1,
        error: err.message
      })
    })

    child.on("close", (code: number | null) => {
      const exitCode = code ?? 1
      if (exitCode !== 0) {
        resolveOutcome({
          repo: task.repo,
          wave: task.wave,
          status: "error",
          exitCode,
          error: stderr.trim() || `Process exited with code ${exitCode}`
        })
        return
      }
      try {
        const parsed = JSON.parse(stdout.trim()) as CustomerEvalReport
        const validation = validateScorecard(parsed)
        resolveOutcome({
          repo: task.repo,
          wave: task.wave,
          status: "ok",
          exitCode: 0,
          report: parsed,
          ...(validation.valid
            ? {}
            : { validationErrors: validation.violations.map((v) => `[${v.code}] ${v.message}`) })
        })
      } catch (parseError) {
        resolveOutcome({
          repo: task.repo,
          wave: task.wave,
          status: "error",
          exitCode: 1,
          error: `Failed to parse CustomerEvalReport JSON: ${String(parseError)}`
        })
      }
    })

    child.stdin.write(task.prompt)
    child.stdin.end()
  })

export const executeWave = async (
  corpus: CustomerOnboardingCorpus,
  options: RunnerOptions
): Promise<WaveExecutionResult> => {
  const plan = planWaveExecution(corpus, options)

  if (options.outDir !== undefined) {
    mkdirSync(options.outDir, { recursive: true })
    const promptsDir = join(options.outDir, "prompts")
    mkdirSync(promptsDir, { recursive: true })
    for (const task of plan.tasks) {
      const filename = `${task.repo.replace(/\//g, "__")}.prompt.md`
      writeFileSync(join(promptsDir, filename), task.prompt + "\n", "utf8")
    }
    writeFileSync(
      join(options.outDir, "plan.json"),
      JSON.stringify(
        {
          ...plan,
          tasks: plan.tasks.map(({ prompt: _prompt, ...rest }) => rest)
        },
        null,
        2
      ) + "\n",
      "utf8"
    )
  }

  if (options.backend === "dry-run") {
    const outcomes: ReadonlyArray<RepoExecutionOutcome> = plan.tasks.map((task) => ({
      repo: task.repo,
      wave: task.wave,
      status: "dry-run",
      exitCode: 0
    }))
    return {
      plan,
      outcomes,
      okCount: outcomes.length,
      errorCount: 0
    }
  }

  // Bounded worker pool with exact `options.concurrency` slots.
  const outcomes: Array<RepoExecutionOutcome> = new Array(plan.tasks.length)
  let nextIndex = 0

  const worker = async (): Promise<void> => {
    while (nextIndex < plan.tasks.length) {
      const current = nextIndex
      nextIndex += 1
      const task = plan.tasks[current]
      if (task === undefined) break
      outcomes[current] = await runSubprocessTask(task)
    }
  }

  const workerCount = Math.min(options.concurrency, plan.tasks.length)
  await Promise.all(Array.from({ length: workerCount }, () => worker()))

  let okCount = 0
  let errorCount = 0
  for (const outcome of outcomes) {
    if (outcome.status === "error") errorCount += 1
    else okCount += 1
  }

  return {
    plan,
    outcomes,
    okCount,
    errorCount
  }
}

export const parseRunnerArgs = (argv: ReadonlyArray<string>): RunnerOptions | "help" => {
  let wave: WaveNumber | undefined
  let tier: CiTier | undefined
  let backend: RunnerBackend = "dry-run"
  let concurrency = 10
  let evaluatorAgent: EvaluatorAgent = "codex-astra"
  let mbpHost = DEFAULT_MBP_HOST
  let outDir: string | undefined
  let commitsToMeasure = 1
  let smithersCiPackage = "smithers-ci@1.0.0-rc.28"

  const requireValue = (flag: string, next: string | undefined): string => {
    if (next === undefined || next.startsWith("--")) {
      throw new Error(`Flag ${flag} requires a value`)
    }
    return next
  }

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === "--help" || arg === "-h") {
      return "help"
    } else if (arg === "--wave") {
      const parsed = Number(requireValue("--wave", argv[i + 1]))
      if (!isWaveNumber(parsed)) {
        throw new Error(`--wave must be an integer 1..10, received "${argv[i + 1]}"`)
      }
      wave = parsed
      i += 1
    } else if (arg === "--tier") {
      const value = requireValue("--tier", argv[i + 1])
      if (!isCiTier(value)) {
        throw new Error(`--tier must be one of ${CI_TIERS.join(" | ")}, received "${value}"`)
      }
      tier = value
      i += 1
    } else if (arg === "--backend") {
      const value = requireValue("--backend", argv[i + 1])
      if (!isRunnerBackend(value)) {
        throw new Error(`--backend must be one of ${RUNNER_BACKENDS.join(" | ")}, received "${value}"`)
      }
      backend = value
      i += 1
    } else if (arg === "--concurrency") {
      const parsed = Number(requireValue("--concurrency", argv[i + 1]))
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new Error(`--concurrency must be a positive integer, received "${argv[i + 1]}"`)
      }
      concurrency = parsed
      i += 1
    } else if (arg === "--agent") {
      evaluatorAgent = requireValue("--agent", argv[i + 1])
      i += 1
    } else if (arg === "--mbp-host") {
      mbpHost = requireValue("--mbp-host", argv[i + 1])
      i += 1
    } else if (arg === "--out") {
      outDir = resolve(requireValue("--out", argv[i + 1]))
      i += 1
    } else if (arg === "--commits") {
      const parsed = Number(requireValue("--commits", argv[i + 1]))
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new Error(`--commits must be a positive integer, received "${argv[i + 1]}"`)
      }
      commitsToMeasure = parsed
      i += 1
    } else if (arg === "--package") {
      smithersCiPackage = requireValue("--package", argv[i + 1])
      i += 1
    } else if (arg !== undefined) {
      throw new Error(`Unknown argument "${arg}". Run with --help for usage.`)
    }
  }

  return {
    ...(wave === undefined ? {} : { wave }),
    ...(tier === undefined ? {} : { tier }),
    backend,
    concurrency,
    evaluatorAgent,
    mbpHost,
    ...(outDir === undefined ? {} : { outDir }),
    commitsToMeasure,
    smithersCiPackage
  }
}

const USAGE_TEXT = [
  "Usage: runner.ts [options]",
  "",
  "Options:",
  "  --wave <1..10>                     Run a specific wave of 10 repos",
  "  --tier <default-10|triggered-90>   Filter repos by CI tier",
  "  --backend <cfbox|mbp-codex|dry-run> Execution backend (default: dry-run)",
  "  --concurrency <N>                  Max concurrent repo evals (default: 10)",
  "  --agent <name>                     Evaluator persona agent (default: codex-astra)",
  `  --mbp-host <host>                  MacBook Pro SSH host (default: ${DEFAULT_MBP_HOST})`,
  "  --out <dir>                        Write generated prompts and plan.json to directory",
  "  --commits <N>                      Measured commits per repo (default: 1 after warmup)",
  "  --package <spec>                   Published smithers-ci package spec",
  "  -h, --help                         Show this help"
].join("\n")

export const runRunnerCli = async (argv: ReadonlyArray<string>): Promise<number> => {
  try {
    const parsed = parseRunnerArgs(argv)
    if (parsed === "help") {
      process.stdout.write(USAGE_TEXT + "\n")
      return 0
    }
    const corpus = loadCorpus100()
    const result = await executeWave(corpus, parsed)
    const summary = {
      backend: result.plan.backend,
      wave: result.plan.wave ?? null,
      tier: result.plan.tier ?? null,
      concurrency: result.plan.concurrency,
      selectedCount: result.plan.selectedCount,
      batchCount: result.plan.batchCount,
      hostGuard: result.plan.hostGuard,
      okCount: result.okCount,
      errorCount: result.errorCount,
      tasks: result.plan.tasks.map((task) => ({
        repo: task.repo,
        wave: task.wave,
        ciTier: task.ciTier,
        promptSha256: task.promptSha256,
        promptChars: task.prompt.length,
        command: task.command
      })),
      outcomes: result.outcomes
    }
    process.stdout.write(JSON.stringify(summary, null, 2) + "\n")
    return result.errorCount === 0 ? 0 : 1
  } catch (error) {
    process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  }
}

const isDirectExecution = process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))

if (isDirectExecution) {
  runRunnerCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code
  })
}
