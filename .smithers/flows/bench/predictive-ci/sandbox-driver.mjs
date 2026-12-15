/** Cold paired package builds. Only reviewed recipes can select code to execute. */
import { execFileSync, spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import { assertAllowedRepoText } from "../../../../packages/ci/src/predictive/BenchmarkSchema.ts"
import { canonicalDigest } from "../../../../packages/ci/src/predictive/Rules.ts"

export const image =
  "node:26.14.0-bookworm-slim@sha256:c54438ba7af5c051f986abcbd084d07111a0c442343f3c27941806a4dddcb57c"
const recipes = JSON.parse(readFileSync(new URL("./recipes.json", import.meta.url), "utf8"))

export const recipeFor = (entry) => {
  assertAllowedRepoText(entry.repo, "repo")
  return recipes.find((r) => r.repo === entry.repo && r.commit === entry.commit)
}

export const buildResourceProfile = (options) => {
  if (options.backend !== "container" || options.cachePolicy !== "cold-cold") {
    throw new Error("Paired builds require cold-cold Docker isolation")
  }
  const { cpus, memoryMb, pidsLimit, timeoutSec } = options
  for (const value of [cpus, memoryMb, pidsLimit, timeoutSec, options.workers]) {
    if (!Number.isSafeInteger(value) || value < 1) throw new Error("Expected positive integer resource limits")
  }
  const profile = {
    backend: "container",
    cpus,
    memoryMb,
    pidsLimit,
    timeoutSec,
    workers: 1,
    cachePolicy: "cold-cold",
    remoteSpendAllowed: false,
    hostExecutionAllowedForThirdParty: false
  }
  return { profile, digest: canonicalDigest({ profile, image }) }
}

// This phase has network access for the pinned source and frozen install only.
// No user mounts, host credentials, shared package stores or host-side extraction.
const prepare = `
node -e 'fetch(process.argv[1]).then(async r=>{if(!r.ok)throw Error(r.status);await require("node:stream/promises").pipeline(r.body,require("node:fs").createWriteStream("repo.tgz"))})' "https://codeload.github.com/$1/tar.gz/$2"
mkdir repo
tar xzf repo.tgz --strip-components=1 -C repo
test -s repo/pnpm-lock.yaml
if grep -Eqi 'elizaos' repo/pnpm-lock.yaml; then exit 20; fi
npm install --prefix tools --no-audit --no-fund --ignore-scripts "$3"
export PATH="/home/node/tools/node_modules/.bin:$PATH"
cd repo
pnpm install --ignore-scripts --frozen-lockfile --reporter=append-only
`
const check = `
export PATH="/home/node/tools/node_modules/.bin:$PATH"
cd repo
pnpm run "$1"
`

export const containerArgs = (profile, volume, name) => [
  "run",
  "--rm",
  "--name",
  name,
  "--init",
  "--cap-drop",
  "ALL",
  "--security-opt",
  "no-new-privileges",
  "--cpus",
  String(profile.cpus),
  "--memory",
  profile.memoryMb + "m",
  "--pids-limit",
  String(profile.pidsLimit),
  "--user",
  "node",
  "--env",
  "CI=true",
  "--volume",
  volume + ":/home/node",
  "--workdir",
  "/home/node"
]

export const runArm = (entry, profile, scripts, phase, overhead = 0) => {
  const recipe = recipeFor(entry)
  if (
    !recipe || scripts.length !== recipe.scripts.length ||
    new Set(scripts).size !== scripts.length || scripts.at(recipe.buildLast ? -1 : 0) !== "build" ||
    !scripts.every((s) => recipe.scripts.includes(s))
  ) throw new Error("Missing or incomplete pinned recipe")
  // Exclude acquisition of the immutable image from both timed arms.
  if (spawnSync("docker", ["image", "inspect", image], { stdio: "ignore", timeout: 30000 }).status !== 0) {
    execFileSync("docker", ["pull", image], { stdio: "ignore", timeout: 300000 })
  }
  const start = performance.now()
  const elapsed = () => performance.now() - start
  const name = "smthrs-bench-" + randomUUID()
  const volume = execFileSync("docker", ["volume", "create"], { encoding: "utf8", timeout: 30000 }).trim()
  const args = containerArgs(profile, volume, name)
  const invoke = (step, commands) => {
    const timeout = Math.floor(profile.timeoutSec * 1000 - elapsed())
    if (timeout <= 0) throw new Error("Arm exceeded time limit")
    try {
      execFileSync("docker", [...args, ...commands], {
        timeout,
        stdio: "ignore",
        maxBuffer: 1024 * 1024
      })
    } catch (error) {
      spawnSync("docker", ["rm", "-f", name], { timeout: 30000, stdio: "ignore" })
      // Never persist arbitrary output from third-party scripts.
      throw new Error(phase + " " + step + " failed (" + (error.code ?? error.status) + ")")
    }
  }
  try {
    invoke("install", [image, "sh", "-euc", prepare, "sh", recipe.repo, recipe.commit, recipe.manager])
    const startupMs = elapsed()
    const targets = scripts.map((target) => {
      const begin = elapsed()
      invoke(target, ["--network", "none", image, "sh", "-euc", check, "sh", target])
      const end = elapsed()
      return {
        target,
        phase,
        status: "passed",
        attribution: "green",
        critical: false,
        durationMs: end - begin,
        startedOffsetMs: begin + overhead,
        finishedOffsetMs: end + overhead
      }
    })
    return { startupMs, targets, wallMs: elapsed() + overhead }
  } finally {
    execFileSync("docker", ["volume", "rm", volume], { timeout: 30000, stdio: "ignore" })
  }
}
