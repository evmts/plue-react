import { chmodSync } from "node:fs"
import { join } from "node:path"
import { assert, describe, expect, it } from "vitest"
import { ci } from "../../src/contract/Inventory.vibe"
import { packagePath, renderFiles } from "../../src/generate/Render.ts"
import { planSteps } from "../../src/generate/Steps.vibe"
import { assemble } from "../../src/inventory/Draft.vibe"
import { readWorkflow } from "../../src/inventory/GithubActions.vibe"
import { runnerStepsOf, stepsLeftOutOf } from "../../src/replay/Summary.vibe"
import { repository, runJob } from "./run.ts"

const file = ".github/workflows/build.yml"
const pin = "actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9"
const inputs = { name: "extension", path: "packages/extension/dist", "if-no-files-found": "error" }
const upload = { name: "Upload extension", uses: pin, with: inputs }
const workflow = (step: unknown, build = "npm run build", extra = {}) =>
  JSON.stringify({
    on: "pull_request",
    jobs: {
      build: {
        "runs-on": "ubuntu-latest",
        steps: [{ uses: "actions/checkout@v4" }, { run: build }, step, { run: "echo done" }],
        ...extra
      }
    }
  })
const inventory = (text: string, applied = false) =>
  assemble("org/project", "a".repeat(40), [
    readWorkflow(file, text, { applied })
  ])

describe("required upload artifacts", () => {
  it("checks the files in order on every run and reports that the upload itself was omitted", () => {
    const source = workflow(upload, "npm run build", {
      strategy: { matrix: { os: ["ubuntu-latest"] } },
      "runs-on": "${{ matrix.os }}"
    })
    const parsed = inventory(source)
    const jobs = ci(parsed)
    const [job] = jobs.jobs
    assert(job)
    expect(job.steps).toHaveLength(3)
    expect(job.steps[0]?.command).toBe("npm run build")
    expect(job.steps[1]?.command).toContain(inputs.path)
    expect(job.steps[2]?.command).toBe("echo done")
    const units = [{ job: job.id }]
    expect(runnerStepsOf(parsed, units)).toEqual([])
    expect(stepsLeftOutOf(parsed, units)).toEqual([{
      job: job.id,
      action: pin,
      why: expect.stringContaining("upload")
    }])
    const plan = planSteps(jobs)
    assert(plan._tag === "Success")
    const rendered = renderFiles(jobs, plan.success, {}, () => planSteps(jobs, false))
    assert(rendered._tag === "Success")
    const body = rendered.success.find((entry) => entry.path === packagePath)?.content
    assert(body)
    const [build, gate, next] = body.split(/const step\d+ = /).slice(1)
    expect(build).toContain("observe: {")
    expect(gate).toContain("cache: false")
    expect(gate).toContain("data: [step0]")
    expect(next).toContain("step1]")
    expect(next).toContain("observe: {")
    expect(ci(inventory(source, true)).jobs).toEqual([])
  })

  it("checks artifacts inside a called build workflow", () => {
    const uses = "./.github/workflows/called.yml"
    const caller = { on: "push", jobs: { build: { uses } } }
    const called = workflow(upload).replace("pull_request", "workflow_call")
    const parsed = readWorkflow(file, JSON.stringify(caller), {
      read: (path) => path === uses.slice(2) ? called : undefined
    })
    const jobs = ci(assemble("org/project", "head", [parsed])).jobs
    expect(jobs.map((job) => job.id)).toEqual(["build.yml:build/build"])
    expect(jobs[0]?.steps[1]?.command).toContain(inputs.path)
    const repeated = { uses, strategy: { matrix: { node: [18, 20] } } }
    const matrixCaller = readWorkflow(file, JSON.stringify({ ...caller, jobs: { build: repeated } }), {
      read: () => called
    })
    expect(ci(assemble("org/project", "head", [matrixCaller])).jobs).toEqual([])
  })

  it.runIf(process.platform === "linux")(
    "accepts an empty regular file and rejects absent, hidden-only and unsupported outputs",
    () => {
      const unreadable = "mkdir dist && chmod 000 dist"
      const cases = [
        ["mkdir -p dist/a && touch 'dist/a/empty file'", 0],
        ["touch dist", 0],
        ["mkdir -p dist && touch dist/a && rm dist/a", 1],
        ["mkdir -p dist/.git && touch dist/.git/a dist/.env", 1],
        ["true", 1],
        ["mkdir dist && touch dist/out && ln -s out dist/link", 1],
        ["ln -s . dist", 1],
        ["mkdir dist && mkfifo dist/socket", 1],
        ...(process.getuid?.() === 0
          ? []
          : [["touch dist && chmod 000 dist", 1] as const, [unreadable, 1] as const])
      ] as const
      for (const [build, code] of cases) {
        const source = workflow({ ...upload, with: { ...inputs, path: "dist" } }, build)
        const repo = repository({ [file]: source })
        try {
          const [job] = ci(inventory(source)).jobs
          assert(job)
          const runs = runJob(repo, job)
          expect(runs.map((r) => r.status), build).toEqual(code ? [0, 1] : [0, 0, 0])
        } finally {
          if (build === unreadable) chmodSync(join(repo.root, "dist"), 0o700)
          repo.remove()
        }
      }
    }
  )

  it.runIf(process.platform === "linux")("rejects an intermediate link even when the destination holds a file", () => {
    const source = workflow(
      upload,
      "mkdir -p actual/extension/dist && touch actual/extension/dist/file && ln -s actual packages"
    )
    const repo = repository({ [file]: source })
    try {
      const [job] = ci(inventory(source)).jobs
      assert(job)
      expect(runJob(repo, job).map((r) => r.status)).toEqual([0, 1])
    } finally {
      repo.remove()
    }
  })

  it("uses the workspace root and overrides a job cache setting only for the check", () => {
    const text = workflow(upload, "echo build", {
      defaults: { run: { "working-directory": "packages" } },
      env: { SMITHERS_CI_CACHE: "true" }
    })
    const [job] = ci(inventory(text)).jobs
    assert(job)
    expect(job.steps.map((step) => [step.cwd, step.env["SMITHERS_CI_CACHE"]])).toEqual([
      ["packages", "true"],
      ["", "false"],
      ["packages", "true"]
    ])
  })

  it("leaves a composite upload and artifact consumers blocked", () => {
    const nested = readWorkflow(file, workflow({ uses: "./setup" }), {
      read: (path) =>
        path === "setup/action.yml" ? JSON.stringify({ runs: { using: "composite", steps: [upload] } }) : undefined
    })
    expect(ci(assemble("repo", "head", [nested])).jobs).toEqual([])
    const downstream = workflow(upload, "echo build", {
      steps: [{ run: "echo build" }, upload, { uses: "actions/download-artifact@v4", with: { name: "extension" } }]
    })
    expect(ci(inventory(downstream)).jobs).toEqual([])
  })

  it("keeps downstream jobs that need the uploaded files on GitHub", () => {
    const parsed = JSON.parse(workflow(upload))
    const download = { uses: "actions/download-artifact@v4", with: { name: "extension" } }
    parsed.jobs.consume = {
      needs: "build",
      "runs-on": "ubuntu-latest",
      steps: [{ uses: "actions/checkout@v4" }, download, { run: "npm test" }]
    }
    expect(ci(inventory(JSON.stringify(parsed))).jobs.map((job) => job.id)).toEqual(["build.yml:build"])
  })

  it("leaves repeated uploads and multi-row jobs with a fixed artifact name on GitHub", () => {
    for (
      const extra of [
        { steps: [{ uses: "actions/checkout@v4" }, { run: "echo build" }, upload, upload] },
        { strategy: { matrix: { node: [18, 20] } } },
        { strategy: { matrix: { os: ["ubuntu-latest", "windows-latest"] } }, "runs-on": "${{ matrix.os }}" }
      ]
    ) expect(ci(inventory(workflow(upload, "echo build", extra))).jobs).toEqual([])
  })

  it("does not assume behavior for other uploads or unsupported paths", () => {
    for (
      const step of [
        { ...upload, uses: "actions/upload-artifact@v7" },
        { ...upload, uses: pin + "0" },
        { ...upload, if: "always()" },
        { ...upload, env: { INPUT_PATH: "elsewhere" } },
        { ...upload, id: "files" },
        { ...upload, name: "${{ matrix.name }}" },
        { ...upload, with: { ...inputs, "include-hidden-files": true } },
        { ...upload, with: { ...inputs, name: "${{ github.ref }}" } },
        { ...upload, with: { ...inputs, overwrite: true } },
        ...[".", "..", "dist/../x", "/tmp", "dist/", "dist/**", ".hidden", "a\nb", "a'b", "a;ls", "${{ matrix.path }}"]
          .map((path) => ({ ...upload, with: { ...inputs, path } }))
      ]
    ) expect(ci(inventory(workflow(step))).jobs, JSON.stringify(step)).toEqual([])
    for (
      const extra of [{ env: { input_path: "elsewhere" } }, { env: { INPUT_NAME: "${{ secrets.NAME }}" } }, {
        "runs-on": "windows-latest"
      }]
    ) {
      expect(ci(inventory(workflow(upload, "echo before", extra))).jobs).toEqual([])
    }
    for (
      const extra of [
        { "runs-on": ["self-hosted", "linux"] },
        { "runs-on": { group: "builds", labels: "ubuntu-latest" } },
        { "runs-on": [] },
        { container: "ubuntu" }
      ]
    ) {
      expect(ci(inventory(workflow(upload, "echo before", extra))).jobs).toEqual([])
    }
    const warning = { ...upload, with: { ...inputs, "if-no-files-found": "warn" } }
    expect(ci(inventory(workflow(warning))).jobs[0]?.kept).toMatchObject([{ uses: pin }])
  })
})
