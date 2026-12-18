/**
 * Compile repository metadata into Smithers' existing durable CI graph. No
 * repository code, package scripts or target declarations run during setup.
 *
 * @since 1.0.0
 */

import { type Manager, managerOf, readObject } from "../decompose/Workspace.vibe"
import { isRecord } from "../inventory/Values.vibe"

/**
 * The tracked paths and root manifest of the revision being configured.
 *
 * @category models
 * @since 1.0.0
 */
export interface HostedInput {
  readonly workspace: boolean
  readonly packageJson: string | undefined
  readonly files: ReadonlyArray<string>
}

/**
 * One machine's ordered steps. A failed install prevents its check running.
 *
 * @category models
 * @since 1.0.0
 */
export interface HostedJob {
  readonly name: string
  readonly steps: ReadonlyArray<{ readonly name: string; readonly run: string }>
}

const manifestOf = (text: string | undefined): Record<string, unknown> => {
  if (text === undefined) return {}
  const manifest = readObject(text)
  if (!manifest) throw new Error("Expected a JSON object in package.json.")
  return manifest
}

/**
 * Use the same package manager precedence as local workspace analysis.
 *
 * @category scheduling
 * @since 1.0.0
 */
export function packageManager(input: Pick<HostedInput, "packageJson" | "files">): Manager {
  return managerOf(manifestOf(input.packageJson), new Set(input.files))
}

// The image includes npm, pnpm, Bun and smthrs. Yarn is installed on demand
// from npm. Only an exact numeric release can enter the generated shell.
const installation = (manager: Manager, files: ReadonlySet<string>, declared: unknown) => {
  switch (manager) {
    case "pnpm":
      return {
        manager,
        install: files.has("pnpm-lock.yaml") ? "pnpm install --frozen-lockfile" : "pnpm install --no-frozen-lockfile"
      }
    case "bun":
      return {
        manager,
        install: files.has("bun.lock") || files.has("bun.lockb") ? "bun install --frozen-lockfile" : "bun install"
      }
    case "npm":
      return {
        manager,
        install: files.has("package-lock.json") || files.has("npm-shrinkwrap.json")
          ? "npm ci --no-audit --no-fund"
          : "npm install --no-audit --no-fund --package-lock=false"
      }
    case "yarn": {
      const version = typeof declared === "string"
        ? /^yarn@(\d{1,3}\.\d{1,3}\.\d{1,3})(?:\+sha(?:224|256|384|512)\.[a-fA-F0-9]+)?$/.exec(declared)?.[1]
        : "1.22.22"
      if (!version) throw new Error("Pin packageManager to a Yarn release, such as yarn@4.6.0.")
      const classic = version.startsWith("1.")
      const yarn = `npm exec --yes --package=${classic ? "yarn" : "@yarnpkg/cli-dist"}@${version} -- yarn`
      // Modern Yarn defaults to immutable installs under CI=true, including
      // on a first checkout that has no lockfile to verify.
      if (!classic && !files.has("yarn.lock")) {
        return { manager: yarn, install: `YARN_ENABLE_IMMUTABLE_INSTALLS=false ${yarn} install` }
      }
      const flag = files.has("yarn.lock") ? (classic ? " --frozen-lockfile" : " --immutable") : ""
      return { manager: yarn, install: `${yarn} install${flag}` }
    }
    case "nub":
      return {
        manager,
        install: files.has("nub.lock") || files.has("pnpm-lock.yaml") || files.has("package-lock.json") ||
            files.has("bun.lock")
          ? "nub install --frozen-lockfile"
          : "nub install"
      }
  }
}

const checks = ["test", "lint", "typecheck", "build"] as const

/**
 * Allocate jobs without a customer fleet or worker count. The number of
 * packages is a sizing hint only. Each machine plans the whole pinned graph
 * and the build CLI owns label partitioning and dependency closure, so later
 * additions to the workspace cannot fall outside a saved list of targets.
 *
 * @category scheduling
 * @since 1.0.0
 */
export function hostedJobs(input: HostedInput): ReadonlyArray<HostedJob> {
  const manifest = manifestOf(input.packageJson)
  const files = new Set(input.files)
  const { install, manager } = installation(managerOf(manifest, files), files, manifest.packageManager)
  const job = (name: string, run: string): HostedJob => ({
    name,
    steps: [
      ...(input.packageJson === undefined ? [] : [{ name: "install", run: `CI=true ${install}` }]),
      { name: "check", run: `CI=true ${run}` }
    ]
  })
  if (input.workspace) {
    // Keep setup overhead sublinear. Bound cold checkouts and simultaneous
    // installs well below the host's 32-job graph ceiling.
    const packages = [...files].filter((file) => /(?:^|\/)PACKAGE\.(?:ts|vibe)$/.test(file)).length
    const count = Math.min(8, Math.max(2, Math.ceil(Math.sqrt(packages))))
    return Array.from(
      { length: count },
      (_, index) => job(`checks-${index + 1}-of-${count}`, `smthrs ci //... --shard ${index}/${count} --ui plain`)
    )
  }
  const scripts = manifest.scripts
  const jobs: Array<HostedJob> = []
  if (isRecord(scripts)) {
    for (const name of checks) {
      if (!Object.hasOwn(scripts, name)) continue
      const command = scripts[name]
      if (typeof command !== "string" || command.trim() === "") {
        throw new Error(`Invalid ${name} script in package.json.`)
      }
      jobs.push(job(name, `${manager} run ${name}`))
    }
  }
  if (jobs.length === 0) {
    throw new Error("Expected a Smithers workspace or a root test, lint, typecheck or build script.")
  }
  return jobs
}

/**
 * A repository workflow for the QuickJS planning realm. Keep the target
 * supplied by the host so each job receives exactly the triggering revision.
 *
 * @category scheduling
 * @since 1.0.0
 */
export function hostedWorkflow(input: HostedInput): string {
  const entries = hostedJobs(input).map(({ name, steps }) =>
    `    "${name}": CiJob.make("${name}", { steps: ${JSON.stringify(steps)} }).call(target)`
  )
  return `import { Flow } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { CiJob } from "@smthrs/sandbox"
import { Schema } from "effect"

export default Flow.make("ci", {
  description: "Check the pushed or proposed commit on Smithers.",
  capabilities: ["sandbox:job"],
  modelInvocable: false,
  payload: { run: Schema.String, repo: Schema.String, sha: Schema.String, ref: Schema.String },
  success: Schema.Record(Schema.String, CiJob.Result),
  body: (target) => Node.all({
${entries.join(",\n")}
  })
})
`
}

/**
 * The hosted workflow and trigger manifest. Setup separately generates a
 * local workspace for projects that have only package scripts.
 * Paths are repository relative. The caller owns conflict detection and writes.
 *
 * @category scheduling
 * @since 1.0.0
 */
export function hostedFiles(input: HostedInput): ReadonlyArray<{ readonly path: string; readonly content: string }> {
  const manifest = {
    apiVersion: 1,
    id: "repository",
    hostedCi: 1,
    contributes: {
      triggers: [
        { on: "github.push", flow: "ci" },
        { on: "github.pull_request", flow: "ci" }
      ]
    }
  }
  return [
    { path: ".smithers/workflows/ci.ts", content: hostedWorkflow(input) },
    { path: ".smithers/factory.json", content: JSON.stringify(manifest, null, 2) + "\n" }
  ]
}
