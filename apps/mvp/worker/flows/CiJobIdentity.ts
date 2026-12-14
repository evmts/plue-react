import { digestSync } from "@smthrs/crypto"
import type { CiJob } from "@smthrs/sandbox"
import type { SandboxBranch } from "../branch/Sandboxes.vibe"

/**
 * The machine job `job` of `target`'s run runs on: one per run and job name, named by a digest of the two, of the kind
 * the job's `machine` names (the deployment's default when absent).
 */
export const machineOf = (target: CiJob.Target, job: CiJob.JobRef): SandboxBranch => {
  const [owner = "", name = ""] = target.repo.split("/")
  return {
    branchId: `job-${digestSync(`job:${target.run}:${job.name}`).slice(0, 40)}`,
    owner,
    name,
    branch: target.sha,
    forge: "github",
    kind: "job",
    ...(job.machine === undefined ? {} : { machine: job.machine }),
    // Every job of the run shares its artifacts (worker/branch/Artifacts.ts); no other run's box can name them.
    artifacts: digestSync(`run:${target.run}`).slice(0, 40),
  }
}

/** Operator approval binds the actual commands, including any computed workflow inputs, to a reviewed public revision. */
export const computePin = (target: CiJob.Target, job: CiJob.Job): string =>
  digestSync(JSON.stringify([
    target.repo, target.sha, target.ref, job.name, job.machine ?? null,
    job.steps.map((step) => [step.name, step.run, step.timeoutSeconds ?? null]),
  ]))

/** Hand-reviewed public sources only. No wildcard owners, forks, pull heads, private checkout or named images. */
export const eligible = (target: CiJob.Target, job: CiJob.JobRef): boolean =>
  (target.repo === "smithersai/smithers" || target.repo === "smithersai/vibelang") &&
  target.ref === "refs/heads/main" && /^[0-9a-f]{40}$/.test(target.sha) && job.machine === undefined

export const approved = (target: CiJob.Target, job: CiJob.JobRef, plan: CiJob.Job | undefined, pin: string): boolean =>
  eligible(target, job) && plan !== undefined && job.name === plan.name && plan.machine === undefined &&
  !plan.steps.some((step) => /eliza|artifacts\.smithers\.internal/i.test(step.run)) &&
  computePin(target, plan) === pin

/** A resumed action must still match the approved plan. Keep only digests in the execution object. */
export const commandDigest = (step: CiJob.Step): string =>
  digestSync(JSON.stringify([step.name, step.run, step.timeoutSeconds ?? null]))

// Only this bootstrap runs as root. The CI user has neither a login environment nor access to the provider user's
// configuration. The root-owned marker protects each command from replay if its durable action lost the response.
const asCi = "runuser -u ci -- env -i HOME=/home/ci USER=ci PATH=/usr/local/bin:/usr/bin:/bin CI=true"
export const boatCheckout = (target: CiJob.Target) => [
  "set -eu",
  "if ! test -d /run/smithers-ci; then useradd --create-home --shell /bin/sh ci; mkdir -m 700 /run/smithers-ci; fi",
  asCi + " sh -ec 'cd /home/ci; git init -q repo; cd repo; " +
    `git -c http.followRedirects=false fetch -q --no-tags --depth=1 https://github.com/${target.repo}.git ${target.sha}; ` +
    `git checkout -q --detach ${target.sha}; test "$(git rev-parse HEAD)" = ${target.sha}'`,
].join("\n")

export const boatStep = (index: number) => [
  "set -eu",
  `mkdir /run/smithers-ci/step-${index}`,
  'command=$(cat; printf x)',
  `exec ${asCi} sh -ec 'cd /home/ci/repo; exec sh -c "$1"' sh "\${command%x}"`,
].join("\n")
