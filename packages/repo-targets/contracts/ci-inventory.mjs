/** Resolve CI commands through the working-tree planner, retaining the actual runner and inputs. */
import { spawnSync } from "node:child_process"
import { channel } from "node:diagnostics_channel"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, resolve } from "node:path"

import { openPackageIndex } from "@smthrs/build-cli/Cli"
import { installEffectResolution } from "@smthrs/build-cli/effect-resolution"
import * as Cargo from "@smthrs/targets/Cargo"
import * as NodeBinary from "@smthrs/targets/NodeBinary"
import * as NodeTest from "@smthrs/targets/NodeTest"
import * as PackageManager from "@smthrs/targets/PackageManager"
import * as Vitest from "@smthrs/targets/Vitest"
import { parseWorkflow } from "../../../.smithers/flows/release/release-rehearsal.mjs"
import { isMain, repoRoot } from "../scripts/workspace-packages.mjs"
import { createPlanner, plannerEnvironment, plannerHasCredentials } from "./ci-planner.mjs"

export const root = repoRoot
export const cli = resolve(root, "packages/smithers/src/bin.ts")

/** Recognize target invocations without silently dropping a newly added option. */
export function targetInvocation(run) {
  if (typeof run !== "string" || !/^pnpm exec smthrs (?:ci|test|build|lint|docs)\b/.test(run)) return undefined
  const match = run.match(/^pnpm exec smthrs (ci|test|build|lint|docs) '(\/\/[^']+)'(.*)$/)
  if (!match) throw new Error(`Unrecognized CI target invocation: ${run}`)
  const [, verb, pattern, whole] = match
  // A sharded job's step runs one shard of its selection, and the job's
  // matrix runs every shard, so the job as a whole runs the full selection.
  const sharded = / --shard \$\{\{ matrix\.shard \}\}\/([1-9]\d*)(?= |$)/.exec(whole)
  const tail = sharded ? whole.replace(sharded[0], "") : whole
  const options = tail.trim() === "" ? [] : tail.trim().match(/"[^"]*"|'[^']*'|\S+/g) ?? []
  const additionalPatterns = []
  while (/^'\/\/[^']+'$/.test(options[0] ?? "")) additionalPatterns.push(options.shift().slice(1, -1))
  let jobs
  let knownRed
  let timings
  let verbose = false
  let skipOtherHosts = false
  let resultsFile
  for (let index = 0; index < options.length; index++) {
    const option = options[index]
    if (option === "--verbose" && !verbose) verbose = true
    else if (option === "--skip-other-hosts" && !skipOtherHosts) skipOtherHosts = true
    else if (option === "--jobs" && jobs === undefined && /^[1-9]\d*$/.test(options[index + 1] ?? "")) {
      jobs = Number(options[++index])
    } else if (option === "--known-red" && knownRed === undefined && /^'[^']+'$/.test(options[index + 1] ?? "")) {
      knownRed = options[++index].slice(1, -1)
    } else if (
      option === "--timings" &&
      verb === "ci" &&
      sharded !== null &&
      timings === undefined &&
      /^'[A-Za-z0-9._/-]+'$/.test(options[index + 1] ?? "") &&
      !options[index + 1].slice(1, -1).split("/").some((part) => part === "" || part === "..")
    ) {
      timings = options[++index].slice(1, -1)
    } else if (option === "--results-file" && resultsFile === undefined && /^"[^"]+"$/.test(options[index + 1] ?? "")) {
      resultsFile = options[++index].slice(1, -1)
    } else throw new Error(`Unrecognized CI target option in: ${run}`)
  }
  return {
    verb,
    pattern,
    ...(additionalPatterns.length ? { additionalPatterns } : {}),
    jobs,
    ...(skipOtherHosts ? { skipOtherHosts } : {}),
    ...(sharded ? { shards: Number(sharded[1]) } : {}),
    ...(timings === undefined ? {} : { timings }),
    ...(knownRed === undefined ? {} : { knownRed }),
    verbose,
    ...(resultsFile === undefined ? {} : { resultsFile })
  }
}

export function planned(verb, pattern, workspace = root) {
  const result = spawnSync(process.execPath, [
    cli,
    verb,
    ...[pattern].flat(),
    "--plan",
    "--json",
    "--workspace",
    workspace
  ], {
    cwd: workspace,
    encoding: "utf8",
    timeout: 120_000,
    killSignal: "SIGKILL",
    maxBuffer: 128 * 1024 * 1024,
    env: plannerEnvironment()
  })
  if (result.error || result.status !== 0) {
    throw new Error(`Planning ${verb} ${pattern} failed: ${result.error ?? result.stdout + result.stderr}`)
  }
  return JSON.parse(result.stdout)
}

/**
 * Run serial inventory selections through the public CLI's real process host.
 * Each invocation parses argv and plans afresh. Only one inventory batch may
 * share declarations and installed trees. The worker rechecks both before returning.
 * Sharing loaded modules in the persistent child avoids CLI startup per row.
 * Its parent enforces the deadline, independent of this host's event loop.
 * The repo-contract test also compares its full output with the executable.
 */
export async function plannedInProcess(verb, pattern, workspace = root, planIndex, selection) {
  // An external caller can use this export too. Workspace declarations read the
  // real process environment, so isolate that invocation before importing them.
  if (plannerHasCredentials()) {
    const planner = createPlanner()
    try {
      return await planner.plan(verb, pattern, workspace)
    } finally {
      await planner.close()
    }
  }
  installEffectResolution()
  const { main } = await import("@smthrs/cli/cli/Entry")
  let stdout = ""
  let stderr = ""
  let status = 0
  await main({
    planIndex,
    planHost: selection?.host,
    argv: [
      verb, ...[pattern].flat(), ...(selection?.skipOtherHosts ? ["--skip-other-hosts"] : []),
      "--plan", "--json", "--workspace", workspace
    ],
    env: plannerEnvironment(),
    stdout: {
      write: (text) => {
        stdout += text
      }
    },
    stderr: {
      write: (text) => {
        stderr += text
      }
    },
    on: (signal, listener) => {
      process.on(signal, listener)
    },
    removeListener: (signal, listener) => {
      process.removeListener(signal, listener)
    },
    setExitCode: (code) => {
      status = code
    }
  })
  if (status !== 0) throw new Error(`Planning ${verb} ${pattern} failed: ${stdout + stderr}`)
  return JSON.parse(stdout)
}

export function runnerFor(metadata, workspace, verb) {
  const attrs = metadata.attrs
  if (metadata.target === "NodeTest") return NodeTest.runArgv({ ...attrs, runtime: attrs.runtime ?? workspace.runtime })
  if (metadata.target === "NodeBinary") {
    return NodeBinary.runArgv({ ...attrs, runtime: attrs.runtime ?? workspace.runtime })
  }
  if (Cargo.packageRules.includes(metadata.target)) {
    const selection = Cargo.selectionOf(attrs)
    if (!selection) throw new Error(`Expand the resolved crate-set runner for ${metadata.target}`)
    return ["cargo", ...Cargo.packageArgs(metadata.target, attrs, selection, verb === "lint" ? "check" : "execute")]
  }
  if (metadata.target === "Vitest") {
    return PackageManager.exec(
      PackageManager.under(attrs.packageManager ?? workspace.packageManager, attrs.runtime),
      ["vitest", ...Vitest.runArguments(attrs)]
    )
  }
  if (attrs.shell !== undefined) return ["/bin/sh", "-c", attrs.shell]
  if (attrs.script !== undefined) return ["script", attrs.script.path]
  if (attrs.command !== undefined) return [attrs.command, ...(attrs.args ?? [])]
  return [metadata.target]
}

// The CLI has already computed every key. Keep the declarations for each
// inventory row without sending the expanded files and key material over IPC.
export function inventorySelection(plan) {
  return {
    roots: plan.roots,
    targets: plan.targets.map(({ label, target, kinds, attrs, key, keyPreview, cacheable, argv, declaredInputs }) => ({
      label,
      target,
      kinds,
      attrs,
      key,
      keyPreview,
      cacheable,
      argv,
      declaredInputs: declaredInputs?.map(({ declaration }) => ({ declaration }))
    }))
  }
}

/** The CLI's ci report already includes metadata. For package verbs, observe
 * the same plan inside the serial worker. Preserve the external JSON shape
 * and send only the fields used by the inventory across the worker boundary.
 */
export async function inventoryPlan(verb, patterns, workspace, planIndex, selection) {
  if (plannerHasCredentials()) {
    const planner = createPlanner()
    try {
      return await planner.inventoryPlan(verb, patterns, workspace, selection)
    } finally {
      await planner.close()
    }
  }
  if (verb === "ci") {
    const plan = await plannedInProcess(verb, patterns, workspace, planIndex, selection)
    return inventorySelection(plan)
  }
  const plans = channel("smithers.build.package-plan")
  const seen = []
  const observe = (nodes) => seen.push(nodes)
  plans.subscribe(observe)
  try {
    const plan = await plannedInProcess(verb, patterns, workspace, planIndex, selection)
    if (seen.length !== 1) throw new Error(`Expected one package plan, observed ${seen.length}`)
    const targets = plan.targets.map((target) => {
      const node = seen[0].get(target.label)
      if (!node || node.label !== target.label || node.rule !== target.rule || node.keyPreview !== target.key) {
        throw new Error(`CLI plan disagrees with package metadata: ${target.label}`)
      }
      const { attrs, kinds, declaredInputs } = node
      return { ...target, target: node.target, attrs, kinds, declaredInputs }
    })
    return { roots: plan.roots, targets }
  } finally {
    plans.unsubscribe(observe)
  }
}

/** Interpret the runner declared by the workflow, even when inspecting it elsewhere. */
export function runnerHost(os) {
  if (/^ubuntu-/.test(os)) return "linux"
  if (/^macos-/.test(os)) return "darwin"
  if (/^windows-/.test(os)) return "win32"
  throw new Error("Unknown CI runner " + os)
}

export async function resolveInventory() {
  if (plannerHasCredentials()) {
    const planner = createPlanner()
    try {
      return await planner.inventory(root)
    } finally {
      await planner.close()
    }
  }
  const workflows = ["ci.yml", "platform.yml"].map((name) =>
    parseWorkflow(readFileSync(resolve(root, ".github/workflows", name), "utf8")))
  const jobs = new Map()
  for (const workflow of workflows) {
    for (const [id, job] of Object.entries(workflow.jobs)) {
      if (jobs.has(id)) throw new Error("Ambiguous CI job " + id)
      jobs.set(id, { job, trigger: Object.keys(workflow.on) })
    }
  }
  const index = await openPackageIndex({ workspace: root })
  const selections = new Map()
  const selectionErrors = []
  const rows = []
  const planner = createPlanner({ inventoryRoot: root })
  try {
    // Every real command is planned, including aggregate CI, build, test, docs and lint.
    for (const [jobId, { job, trigger }] of jobs) {
      for (const step of job.steps ?? []) {
        const invocation = targetInvocation(step.run)
        if (!invocation) continue
        const { verb, pattern, additionalPatterns = [] } = invocation
        const patterns = [pattern, ...additionalPatterns]
        const platforms = job.strategy?.matrix?.include ?? [{ os: job["runs-on"], advisory: false }]
        // Read setup-node's pinned release from its version file as well as inline versions.
        const runtimes = job.steps.flatMap((entry) =>
          entry.with?.["node-version"] ?
            [`Node ${entry.with["node-version"]}`]
            : entry.with?.["node-version-file"]
            ? [`Node ${readFileSync(resolve(root, entry.with["node-version-file"]), "utf8").trim()}`]
            : entry.with?.["bun-version"]
            ? [`Bun ${entry.with["bun-version"]}`]
            : []
        )
        if (job.steps.some((entry) => entry.run?.includes("rustup toolchain install"))) {
          const channel = readFileSync(resolve(root, "rust-toolchain.toml"), "utf8").match(/channel\s*=\s*"([^"]+)"/)
            ?.[1]
          if (!channel) throw new Error("Rust tier has no pinned channel")
          runtimes.push(`Rust ${channel}`)
        }
        for (const platform of platforms) {
          const host = runnerHost(platform.os)
          const identity = host + " " + `${verb} ${patterns.join(" ")}` + (invocation.skipOtherHosts ? " --skip-other-hosts" : "")
          if (!selections.has(identity)) {
            console.error(`Resolving CI selection: ${identity}`)
            try {
              const started = performance.now()
              const plan = await planner.inventoryPlan(verb, patterns, root, { host, skipOtherHosts: invocation.skipOtherHosts })
              console.error(JSON.stringify({ ciSelection: identity, cliDurationMs: performance.now() - started }))
              selections.set(identity, plan)
            } catch (error) {
              // Retain the other real selections for diagnosis; neither this CLI
              // nor the repo-contract test can pass with an unresolved command.
              console.error(JSON.stringify({ ciSelection: identity, status: "failed", error: String(error) }))
              selectionErrors.push({ command: identity, error: String(error) })
              selections.set(identity, { roots: [], targets: [] })
            }
          }
          const plan = selections.get(identity)
          for (const selected of plan.targets) {
            const metadata = selected
            if (
              metadata === undefined || typeof metadata.target !== "string" || !Array.isArray(metadata.kinds) ||
              metadata.attrs == null
            ) {
              throw new Error(`Selected target has no runner metadata: ${selected.label}`)
            }
            const attrs = metadata.attrs
            rows.push({
              job: jobId,
              step: step.name,
              trigger,
              verb,
              pattern,
              ...(additionalPatterns.length ? { additionalPatterns } : {}),
              platform: platform.os,
              required: ![true, "true"].includes(platform.advisory),
              runtimes,
              label: selected.label,
              actionKey: selected.key ?? selected.keyPreview,
              selectedRoot: plan.roots.includes(selected.label),
              kind: metadata.kinds,
              rule: metadata.target,
              runner: selected.argv ?? runnerFor(metadata, index.workspace, verb),
              cwd: metadata.target.startsWith("Cargo.")
                ? "."
                : attrs.cwd ?? (selected.label.slice(2).split(":")[0] || "."),
              config: attrs.config ?? attrs.tsconfig ?? null,
              inputs: selected.declaredInputs?.map((input) => input.declaration) ??
                [...(attrs.srcs ?? attrs.sources ?? []), ...(attrs.tests ?? []), ...(attrs.data ?? [])],
              coverage: attrs.coverage ?? null,
              cacheable: selected.cacheable,
              declaredCache: attrs.cache ?? null
            })
          }
        }
      }
    }
    // A failed selection discards its child. Preserve that command's diagnostic.
    if (selections.size > 0 && selectionErrors.length === 0) await planner.verifyInventory()
    return {
      schemaVersion: 1,
      node: process.version,
      platform: process.platform,
      selectionErrors,
      selections: [...selections].map(([command, plan]) => ({ command, roots: plan.roots })),
      rows
    }
  } finally {
    await planner.close()
  }
}

if (isMain(import.meta)) {
  const inventory = await resolveInventory()
  const destination = process.argv[2]
  if (destination) {
    mkdirSync(dirname(resolve(destination)), { recursive: true })
    writeFileSync(destination, `${JSON.stringify(inventory, null, 2)}\n`)
  } else console.log(JSON.stringify(inventory, null, 2))
  if (inventory.selectionErrors.length > 0) process.exitCode = 1
}
