import * as Arbitrary from "effect/Arbitrary"
import * as Schema from "effect/Schema"
import { expect, it } from "vitest"
import { type Inventory, withStaticExclusions } from "../../src/contract/Inventory.vibe"
import { readWorkflow } from "../../src/inventory/GithubActions.vibe"
import { check } from "../replay/fuzz.ts"

const inventory = (jobs: Record<string, unknown>): Inventory => ({
  version: 1,
  repository: "fixture",
  commit: "abc",
  ...readWorkflow(".github/workflows/pr.yml", JSON.stringify({ on: "pull_request", jobs }))
})

const node = Arbitrary.all({
  secret: Arbitrary.schema(Schema.Boolean),
  needs: Arbitrary.array(Arbitrary.schema(Schema.Boolean), { maxLength: 12 })
})

it("identifies every downstream job blocked by a credential, in either declaration order", () =>
  check(Arbitrary.array(node, { minLength: 1, maxLength: 12 }), 171226, (nodes) => {
    // Build the expected set in topological order, independently of the CI planner.
    const blocked = new Set<string>()
    const jobs = nodes.map(({ secret, needs }, i) => {
      const name = "job" + i
      const parents = nodes.slice(0, i).flatMap((_, j) => needs[j] ? ["job" + j] : [])
      if (secret || parents.some((parent) => blocked.has(parent))) blocked.add(name)
      return [name, {
        "runs-on": "ubuntu-latest",
        needs: parents,
        steps: [
          { uses: "actions/checkout@v4" },
          { run: "pnpm test", ...(secret ? { env: { TEST_KEY: "${{ secrets.TEST_KEY }}" } } : {}) }
        ]
      }] as const
    })
    for (const order of [jobs, [...jobs].reverse()]) {
      const source = inventory(Object.fromEntries(order))
      const listing = withStaticExclusions(source)
      expect(listing.jobs).toBe(source.jobs)
      expect(listing.staticExclusions?.map((entry) => entry.job).sort() ?? [])
        .toEqual([...blocked].map((name) => "pr.yml:" + name).sort())
    }
  }))

it("names a missing prerequisite but keeps a native workspace's source jobs descriptive", () => {
  const source = inventory({ gate: { "runs-on": "ubuntu-latest", needs: "missing", steps: [{ run: "true" }] } })
  expect(withStaticExclusions(source).staticExclusions).toEqual([{
    job: "pr.yml:gate",
    reasons: [{ feature: "needs", detail: "pr.yml:gate needs pr.yml:missing, which is missing" }]
  }])
  const cleared = withStaticExclusions({ ...withStaticExclusions(source), jobs: [] })
  expect(cleared.staticExclusions).toBeUndefined()
  const native = { ...source, unsupported: [{ feature: "smithers-build", detail: "WORKSPACE.ts" }] }
  expect(withStaticExclusions(native)).toBe(native)
})

it("never admits secret, deploy-environment, or write-permission jobs when TURBO_TEAM/TURBO_TOKEN are present", () =>
  check(
    Arbitrary.all({
      kind: Arbitrary.schema(Schema.Literals(["secret", "environment", "write-permission", "clean"])),
      hasTurboVar: Arbitrary.schema(Schema.Boolean),
      hasTurboSecret: Arbitrary.schema(Schema.Boolean)
    }),
    171227,
    ({ kind, hasTurboVar, hasTurboSecret }) => {
      const env: Record<string, string> = {
        ...(hasTurboSecret ? { TURBO_TOKEN: "${{ secrets.TURBO_TOKEN }}" } : {}),
        ...(hasTurboVar ? { TURBO_TEAM: "${{ vars.TURBO_TEAM }}" } : {}),
        ...(kind === "secret" ? { DEPLOY_TOKEN: "${{ secrets.DEPLOY_TOKEN }}" } : {})
      }
      const source = inventory({
        target: {
          "runs-on": "ubuntu-latest",
          ...(kind === "environment" ? { environment: "production" } : {}),
          ...(kind === "write-permission" ? { permissions: { contents: "write" } } : {}),
          env,
          steps: [
            { uses: "actions/checkout@v4" },
            { run: "pnpm test" }
          ]
        },
        downstream: {
          "runs-on": "ubuntu-latest",
          needs: "target",
          steps: [{ uses: "actions/checkout@v4" }, { run: "pnpm verify" }]
        }
      })
      const listing = withStaticExclusions(source)
      if (kind === "clean") {
        expect(listing.staticExclusions).toBeUndefined()
      } else {
        expect(listing.staticExclusions?.map((entry) => entry.job).sort()).toEqual([
          "pr.yml:downstream",
          "pr.yml:target"
        ])
        const targetReasons = listing.staticExclusions?.find((entry) => entry.job === "pr.yml:target")?.reasons ?? []
        expect(targetReasons.map((reason) => reason.feature)).toContain(kind)
      }
    }
  ))
