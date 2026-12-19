import { describe, expect, it } from "vitest"
import { labelsOf } from "../../src/contract/Shard.vibe"
import { hostedFiles, type HostedInput, hostedJobs, hostedWorkflow, packageManager } from "../../src/live/Hosted.ts"

const scripts = { build: "make", typecheck: "tsc", lint: "eslint", test: "vitest", publish: "do not run" }
const ordinary = (files: Array<string> = [], manager?: string): HostedInput => ({
  workspace: false,
  files,
  packageJson: JSON.stringify({ scripts, packageManager: manager })
})

describe("hosted Smithers CI", () => {
  it.each([
    ["nub.lock", "pnpm@10.0.0", "pnpm", "pnpm install --no-frozen-lockfile"],
    ["nub.lock", undefined, "nub", "nub install --frozen-lockfile"],
    ["pnpm-lock.yaml", "nub@1.0.0", "nub", "nub install --frozen-lockfile"],
    ["package-lock.json", "nub@1.0.0", "nub", "nub install --frozen-lockfile"],
    ["bun.lock", "nub@1.0.0", "nub", "nub install --frozen-lockfile"],
    ["nested/nub.lock", "nub@1.0.0", "nub", "nub install"],
    ["pnpm-lock.yaml", undefined, "pnpm", "pnpm install --frozen-lockfile"],
    ["bun.lock", undefined, "bun", "bun install --frozen-lockfile"],
    ["bun.lockb", undefined, "bun", "bun install --frozen-lockfile"],
    ["npm-shrinkwrap.json", undefined, "npm", "npm ci --no-audit --no-fund"],
    ["package-lock.json", undefined, "npm", "npm ci --no-audit --no-fund"],
    ["nested/yarn.lock", undefined, "npm", "npm install --no-audit --no-fund --package-lock=false"],
    ["yarn.lock", "bun@1.3.0", "bun", "bun install"],
    ["package-lock.json", "pnpm@10.0.0", "pnpm", "pnpm install --no-frozen-lockfile"]
  ])("installs %s with %s and runs only checks", (file, declared, manager, install) => {
    const input = ordinary([file], declared)
    expect(packageManager(input)).toBe(manager)
    expect(hostedJobs(input)).toEqual(["test", "lint", "typecheck", "build"].map((name) => ({
      name,
      steps: [
        { name: "install", run: "CI=true " + install },
        { name: "check", run: `CI=true ${manager} run ${name}` }
      ]
    })))
  })

  it.each(
    [
      [undefined, ["yarn.lock"], "yarn@1.22.22", " --frozen-lockfile"],
      ["yarn@4.6.0+sha512.ff", ["yarn.lock"], "@yarnpkg/cli-dist@4.6.0", " --immutable"],
      ["yarn@1.22.21", [], "yarn@1.22.21", ""]
    ] as const
  )("resolves Yarn %s on the host image without Corepack", (manager, files, binary, flag) => {
    const yarn = `CI=true npm exec --yes --package=${binary} -- yarn`
    expect(hostedJobs(ordinary([...files], manager))[0]?.steps.map(({ run }) => run)).toEqual([
      yarn + " install" + flag,
      yarn + " run test"
    ])
  })

  it("allows modern Yarn to generate a missing lockfile only during install", () => {
    const yarn = "npm exec --yes --package=@yarnpkg/cli-dist@4.6.0 -- yarn"
    expect(hostedJobs(ordinary([], "yarn@4.6.0"))[0]?.steps.map(({ run }) => run)).toEqual([
      "CI=true YARN_ENABLE_IMMUTABLE_INSTALLS=false " + yarn + " install",
      "CI=true " + yarn + " run test"
    ])
  })

  it("refuses an invalid manifest, unsafe Yarn version, missing and invalid scripts", () => {
    const input = ordinary()
    for (
      const packageJson of [
        undefined,
        "null",
        "{}",
        "{",
        "{\"scripts\":{\"test\":1}}",
        "{\"scripts\":{\"lint\":\" \"}}"
      ]
    ) {
      expect(() => hostedFiles({ ...input, packageJson })).toThrow()
    }
    for (const bad of ["yarn@4.0.0; echo unsafe", "yarn@latest", "yarn@4.5.0\n"]) {
      expect(() => hostedJobs(ordinary([], bad))).toThrow(/Yarn/)
    }
  })

  it("emits only inert script names, no script bodies, operator credentials or fleet configuration", () => {
    const input = {
      ...ordinary(),
      packageJson: JSON.stringify({ scripts: { lint: "`require('secret')`", "build; deploy": "secret" } })
    }
    const files = hostedFiles(input)
    expect(files.map(({ path }) => path)).toEqual([".smithers/workflows/ci.ts", ".smithers/factory.json"])
    expect(files[0]?.content).toBe(hostedWorkflow(input))
    expect(files[0]?.content).toContain("npm run lint")
    expect(files[0]?.content).not.toMatch(/secret|require|deploy|--remote|--workers|TOKEN|machine:/)
    expect(JSON.parse(files[1]!.content).contributes.triggers).toEqual([
      { on: "github.push", flow: "ci" },
      { on: "github.pull_request", flow: "ci" }
    ])
    expect(hostedJobs(input)).toHaveLength(1)
  })

  it("uses package count as a sizing hint only, accounting for each label exactly once at every width", () => {
    // Exhaust every width and every package-count threshold. Seeded random
    // Unicode labels exercise the published UTF-16 partition contract.
    let seed = 0x12c1
    const labels = Array.from({ length: 157 }, (_, i) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      return `//pkg${i}:${String.fromCodePoint(0x10000 + seed % 0xeffff)}`
    })
    for (let n = 0; n <= 100; n++) {
      const files = Array.from({ length: n }, (_, i) => `folder${i}/PACKAGE.${i % 2 === 0 ? "ts" : "vibe"}`)
      const input = { workspace: true, files: [...files, ...files, "NOTPACKAGE.ts"], packageJson: undefined }
      const jobs = hostedJobs(input)
      expect(jobs).toEqual(hostedJobs({ ...input, files: files.reverse() }))
      expect(jobs.length).toBe(Math.max(2, Math.min(8, Math.ceil(Math.sqrt(n)))))
      const owned = jobs.flatMap(({ name, steps }, i) => {
        expect(name).toBe(`checks-${i + 1}-of-${jobs.length}`)
        expect(steps).toEqual([{
          name: "check",
          run: `CI=true smthrs ci //... --shard ${i}/${jobs.length} --ui plain`
        }])
        return labelsOf(labels, { index: i, count: jobs.length })
      })
      expect(owned.sort()).toEqual([...labels].sort())
    }
  })
})
