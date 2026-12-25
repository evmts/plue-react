#!/usr/bin/env node
// Says, before any setup, whether Smithers CI can replay a second repository
// on this machine, and what to fix first when it cannot.
//
// It never runs the repository's code. It reads `smithers-ci inventory --json`
// (a static reader), a few root files and git metadata, and probes the host.
// A blocker is only reported for a prerequisite this file covers (`covered`);
// "ready" means none of those is missing. It is not a promise that tests pass.
import { spawnSync } from "node:child_process"
import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from "node:fs"
import { delimiter, join } from "node:path"
import { fileURLToPath } from "node:url"

/** Every blocker this check can report, with the next step a person takes. */
export const covered = {
  "no-git": "run it in a Git checkout with at least one commit",
  "short-history": "fetch more history, or accept a shorter comparison with raw times only",
  "ci-absent-in-history": "replay fewer commits: the older ones have no workflow",
  "no-gate-job": "add a pull request workflow Smithers can read",
  "unsupported-job": "move this out of the pull request job, or keep the job on its current CI",
  "needs-blocked-job": "clear the blocker on the job it needs",
  "other-system": "replay this job on a machine with that system",
  "missing-tool": "install the tool and put it on PATH",
  "missing-lockfile": "commit the lockfile the install command requires",
  "missing-script": "add the package.json script or fix the workflow",
  "no-jail": "use Linux with working bubblewrap",
  "launcher-node": "launch Smithers with Node 22.19 or newer (26.15.1 or newer on Node 26)"
}

// The features `packages/ci/src/contract/Inventory.vibe` calls harmless: the job still runs with them.
const harmless = new Set(["host-action", "trigger-filter", "condition-false", "unkept-result"])
const pullRequest = new Set(["pull_request", "pull_request_target", "merge_group"])

/** The program a setup tool is looked up as, when its name differs. */
const programs = { python: ["python3", "python"], rust: ["rustc", "cargo"] }

const systemOf = (label) =>
  /^macos/i.test(label) ? "darwin" : /^windows/i.test(label) ? "win32" : /^ubuntu/i.test(label) ? "linux" : undefined

/** The runner of every variant, as `Job.runsOn` and `Job.runners` hold them. */
const runnersOf = ({ matrix, runners, runsOn }) =>
  runners ?? (runsOn === undefined
    ? []
    : matrix.length === 0
    ? [runsOn]
    : matrix.map((variant) =>
      runsOn.replace(/\$\{\{\s*matrix\.([\w.-]+)\s*\}\}/g, (whole, key) => Object.hasOwn(variant, key) ? variant[key] : whole)
    ))

const lockfiles = [
  [/^npm (?:ci|clean-install)(?:\s|$)/, ["package-lock.json", "npm-shrinkwrap.json"]],
  [/^pnpm (?:install|i)\b.*--frozen-lockfile/, ["pnpm-lock.yaml"]],
  [/^yarn (?:install )?.*--(?:immutable|frozen-lockfile)/, ["yarn.lock"]],
  [/^bun (?:install|i|ci)\b.*--frozen-lockfile|^bun ci\b/, ["bun.lock", "bun.lockb"]]
]

// Plain commands only: anything a shell would have to interpret is left alone.
const plain = /^[A-Za-z0-9_.@/:=, -]+$/
const shellWords = new Set((". : [ alias break case cd command continue do done echo elif else esac eval exec exit export " +
  "false fi for function if local printf pwd read return set shift source test then time trap true type ulimit umask " +
  "unset until wait while").split(" "))

const commandsOf = (text) =>
  (/\\\n|<</.test(text) ? [] : text.split(/\n|&&/)).map((line) => line.trim()).filter((line) => plain.test(line))

/** Node versions the published CLI supports. */
export const launcherSupported = (version) => {
  const [major, minor, patch] = version.replace(/^v/, "").split(".").map((part) => Number.parseInt(part, 10))
  if (major === 26) return minor > 15 || (minor === 15 && patch >= 1)
  return major > 22 || (major === 22 && minor >= 19)
}

/**
 * Decides from facts alone, so every rule can be tested without a machine.
 *
 * `repo`: { commits, commitsWithCi, files: Set of root files, scripts: names or undefined }
 * `host`: { platform, node, jail, root, has(program) }
 */
export const assess = ({ inventory, repo, host, commits = 10 }) => {
  const blockers = []
  const warnings = []
  const block = (code, detail, job) =>
    blockers.push({ code, ...(job === undefined ? {} : { job }), detail, fix: covered[code] })

  if (!host.jail) block("no-jail", "bwrap cannot start an isolated process here")
  if (!launcherSupported(host.node)) block("launcher-node", `this is Node ${host.node}`)
  if (host.root) warnings.push("running as root: the replay refuses without --allow-root")
  if (repo.commits === 0) block("no-git", "no commit found")
  else if (repo.commits < commits + 1) {
    block("short-history", `${repo.commits} first-parent commits, ${commits + 1} needed (one warms the cache)`)
  }
  if (repo.commits > 0 && repo.commitsWithCi < Math.min(repo.commits, commits + 1)) {
    block("ci-absent-in-history", `${repo.commitsWithCi} of the last ${Math.min(repo.commits, commits + 1)} commits have a workflow`)
  }

  const actions = (inventory?.jobs ?? []).filter((job) => job.source === "github-actions")
  const gates = new Set(actions.filter((job) => job.triggers.some((each) => pullRequest.has(each))).map((job) => job.id))
  if (gates.size === 0 && repo.commits > 0) block("no-gate-job", "no GitHub Actions job runs on a pull request")
  // A gate brings the jobs it needs, whatever starts them.
  const byId = new Map(actions.map((job) => [job.id, job]))
  for (const id of gates) for (const need of byId.get(id)?.needs ?? []) if (byId.has(need)) gates.add(need)

  const stopped = new Set()
  const stop = (job, code, detail) => {
    if (blockers.some((each) => each.job === job.id && each.code === code && each.detail === detail)) return
    stopped.add(job.id)
    block(code, detail, job.id)
  }
  for (const id of gates) {
    const job = byId.get(id)
    for (const { detail, feature } of job.unsupported) {
      if (!harmless.has(feature)) stop(job, "unsupported-job", `${feature}: ${detail}`)
    }
    // The inventory lists a secret on its step, not under `unsupported`; cache credentials are already removed.
    for (const step of job.steps) {
      if (step.secrets.length > 0) stop(job, "unsupported-job", `secret: ${step.id} receives ${step.secrets.join(", ")}`)
    }
    if (job.steps.length === 0) stop(job, "unsupported-job", "no-command: it has no command to run")
    for (const label of new Set(runnersOf(job))) {
      const system = systemOf(label)
      if (system !== undefined && system !== host.platform) stop(job, "other-system", `runs on ${label}`)
    }
    for (const step of job.steps) {
      for (const command of commandsOf(step.command)) {
        const [program, ...args] = command.split(/\s+/)
        const here = step.cwd === "" || step.cwd === undefined
        if (here) {
          for (const [pattern, files] of lockfiles) {
            if (pattern.test(command) && !files.some((file) => repo.files.has(file))) {
              stop(job, "missing-lockfile", `\`${command}\` needs ${files[0]}`)
            }
          }
          const script = /^(?:npm|pnpm|yarn|bun)$/.test(program) && args[0] === "run" ? args[1] : undefined
          if (script !== undefined && !script.startsWith("-") && repo.scripts !== undefined && !repo.scripts.has(script)) {
            stop(job, "missing-script", `\`${command}\` names no script`)
          }
        }
        // A later step can run what an earlier one installed, so only a bare name nothing here could supply counts.
        if (!shellWords.has(program) && /^[A-Za-z][\w.-]*$/.test(program) && !host.has(program) &&
          !setsUp(inventory, job, program)) {
          warnings.push(`${job.id}: \`${program}\` is not on PATH`)
        }
      }
    }
  }
  for (const tool of inventory?.toolchains ?? []) {
    if (tool.job === undefined || !gates.has(tool.job)) continue
    const names = programs[tool.name] ?? [tool.name]
    if (!names.some((name) => host.has(name))) stop(byId.get(tool.job), "missing-tool", `sets up ${tool.name}${tool.version ? ` ${tool.version}` : ""}`)
  }
  for (let grew = true; grew;) {
    grew = false
    for (const id of gates) {
      const need = byId.get(id).needs.find((each) => stopped.has(each))
      if (need === undefined || stopped.has(id)) continue
      stop(byId.get(id), "needs-blocked-job", `needs ${need}`)
      grew = true
    }
  }
  return { verdict: blockers.length === 0 ? "ready" : "blocked", gates: [...gates].sort(), blockers, warnings: [...new Set(warnings)] }
}

const setsUp = (inventory, job, program) =>
  (inventory.toolchains ?? []).some((tool) => tool.job === job.id && (programs[tool.name] ?? [tool.name]).includes(program))

const onPath = (program) =>
  (process.env.PATH ?? "").split(delimiter).some((directory) => {
    try {
      const file = join(directory, program)
      accessSync(file, constants.X_OK)
      return statSync(file).isFile()
    } catch {
      return false
    }
  })

export const probeHost = () => ({
  platform: process.platform,
  node: process.versions.node,
  root: process.getuid?.() === 0,
  jail: process.platform === "linux" && spawnSync("bwrap", ["--ro-bind", "/", "/", "true"], { stdio: "ignore" }).status === 0,
  has: onPath
})

// The repository's own git configuration must not start a program.
const git = (root, args) => {
  const run = spawnSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], {
    cwd: root, encoding: "utf8", maxBuffer: 64_000_000, env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0" }
  })
  return run.status === 0 ? run.stdout : ""
}

export const probeRepo = (root, commits = 10) => {
  const chain = git(root, ["rev-list", "--first-parent", `--max-count=${commits + 1}`, "HEAD"]).split("\n").filter(Boolean)
  const files = new Set(git(root, ["ls-tree", "--name-only", "HEAD"]).split("\n").filter(Boolean))
  let scripts
  try {
    scripts = new Set(Object.keys(JSON.parse(git(root, ["show", "HEAD:package.json"])).scripts ?? {}))
  } catch {
    scripts = undefined
  }
  const commitsWithCi = chain.filter((commit) => git(root, ["ls-tree", commit, ".github/workflows/"]) !== "").length
  return { commits: chain.length, commitsWithCi, files, scripts }
}

export const readInventory = (root, cli) => {
  const run = spawnSync(process.execPath, [cli, "inventory", "--json"], { cwd: root, encoding: "utf8", maxBuffer: 64_000_000 })
  if (run.status !== 0) throw new Error(`smithers-ci inventory exited ${run.status}: ${run.stderr.trim().split("\n").at(-1)}`)
  return JSON.parse(run.stdout)
}

export const check = (root, { cli, inventory, commits = 10 }) =>
  assess({
    inventory: inventory === undefined ? readInventory(root, cli) : JSON.parse(readFileSync(inventory, "utf8")),
    repo: probeRepo(root, commits), host: probeHost(), commits
  })

const usage = "usage: readiness.mjs <repo> (--cli <smithers-ci.mjs> | --inventory <file.json>) [--commits 10] [--json]"

const main = (args) => {
  const options = {}
  const rest = []
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--json") options.json = true
    else if (/^--(?:cli|inventory|commits)$/.test(args[i]) && args[i + 1] !== undefined) options[args[i].slice(2)] = args[++i]
    else rest.push(args[i])
  }
  const commits = Number(options.commits ?? 10)
  if (rest.length !== 1 || !existsSync(rest[0]) || !Number.isSafeInteger(commits) || commits < 1 ||
    (options.cli === undefined) === (options.inventory === undefined)) {
    console.error(usage)
    return 2
  }
  const result = check(rest[0], { ...options, commits })
  if (options.json) console.log(JSON.stringify(result, null, 2))
  else {
    console.log(result.verdict)
    for (const each of result.blockers) console.log(`  ${each.code}${each.job ? ` ${each.job}` : ""}: ${each.detail}\n    ${each.fix}`)
    for (const each of result.warnings) console.log(`  warning: ${each}`)
  }
  return result.verdict === "ready" ? 0 : 1
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2))
  } catch (error) {
    console.error(`readiness: ${error.message}`)
    process.exitCode = 2
  }
}
