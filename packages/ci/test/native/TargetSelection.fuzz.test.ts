import * as Arbitrary from "effect/Arbitrary"
import * as Schema from "effect/Schema"
import { expect, it } from "vitest"
import type { Inventory, Job } from "../../src/contract/Inventory.vibe"
import { chosenFor, covers, plansFor } from "../../src/native/Targets.vibe"
import { check } from "../replay/fuzz.ts"

// Every package has another target and another child outside the generated
// requests. This makes a wildcard distinguishable from every narrower request.
const packages = ["app", "app/ui", "app/ui/core", "apps", "app/ui-kit"] as const
const selectors = [":test", ":build", ":*", "/..."] as const
const universe = ["", ...packages, ...packages.map((name) => name + "/other")]
  .flatMap((name) => ["test", "build", "other"].map((task) => ({ name, task })))

type Selector = { readonly name: string; readonly suffix: typeof selectors[number] }
const pattern = ({ name, suffix }: Selector) => "//" + name + suffix
const expand = ({ name, suffix }: Selector) => {
  const path = name.split("/")
  return universe.filter((target) =>
    suffix === "/..."
      ? path.every((segment, i) => target.name.split("/")[i] === segment)
      : target.name === name && (suffix === ":*" || suffix === ":" + target.task)
  )
}

const selector = Arbitrary.all({
  name: Arbitrary.schema(Schema.Literals(packages)),
  suffix: Arbitrary.schema(Schema.Literals(selectors))
})

it("accounts for every expanded matrix call and reports exactly the jobs outside the requested targets", async () => {
  const input = Arbitrary.all({
    requested: Arbitrary.array(selector, { minLength: 1, maxLength: 5 }),
    calls: Arbitrary.array(
      Arbitrary.all({
        packages: Arbitrary.array(Arbitrary.schema(Schema.Literals(packages)), { minLength: 1, maxLength: 4 }),
        suffix: Arbitrary.schema(Schema.Literals(selectors)),
        verb: Arbitrary.schema(Schema.Literals(["test", "lint", "build"])),
        wrapper: Arbitrary.schema(Schema.Literals(["pnpm exec smthrs", "env CI=1 smithers-build", "npx smthrs"])),
        exclusive: Arbitrary.schema(Schema.Boolean)
      }),
      { minLength: 2, maxLength: 6 }
    )
  })
  await check(input, 121707, ({ calls, requested }) => {
    const jobs = calls.map(({ packages, suffix, verb, wrapper, exclusive }, i): Job => {
      const id = "job-" + i
      // Only the last job is triggered directly. Everything it needs is still part of CI.
      const command = [
        "cat <<-'END'",
        "\tsmthrs test //example:ignored",
        "\tEND",
        wrapper + " " + verb + " --jobs 2 >>\"//output:ignored\" \"//${{ matrix.pkg }}" + suffix + "\"" +
        (exclusive ? " --include-exclusive" : "") + " # //comment:ignored"
      ].join("\n")
      return {
        id,
        source: "github-actions",
        file: ".github/workflows/ci.yml",
        name: id,
        triggers: [i === calls.length - 1 ? "push" : "workflow_call"],
        needs: i === 0 ? [] : ["job-" + (i - 1)],
        matrix: packages.map((pkg) => ({ pkg })),
        steps: [{ id: id + ":1", command, cwd: "", env: {}, secrets: [] }],
        unsupported: []
      }
    })
    const inventory: Inventory = {
      version: 1,
      repository: "test/selector",
      commit: "0000000",
      toolchains: [],
      jobs
    }
    const perJob = calls.map((call) => call.packages.map((name) => ({ name, suffix: call.suffix })))
    const plans = calls.flatMap(({ verb, exclusive }, i) =>
      perJob[i]!.map((item) => [verb, pattern(item), ...(exclusive ? ["--include-exclusive"] : [])])
    )
    expect(plansFor(inventory)).toEqual(plans)
    expect(chosenFor(inventory)).toEqual({
      patterns: [...new Set(perJob.flat().map(pattern))],
      from: "ci",
      left: []
    })

    const selected = new Set(requested.flatMap(expand))
    const expectedMissing = perJob.map((items) =>
      new Set(items.filter((item) => expand(item).some((target) => !selected.has(target))).map(pattern))
    )
    const chosen = chosenFor(inventory, requested.map(pattern))
    expect(chosen.from).toBe("request")
    expect(chosen.patterns).toEqual([...new Set(requested.map(pattern))])
    expect(chosen.left).toEqual(jobs.flatMap(({ id, file }, i) => {
      const missing = expectedMissing[i]!.size
      const total = new Set(perJob[i]!.map(pattern)).size
      return missing === 0 ? [] : [{
        job: id,
        reasons: [{
          feature: "not-selected",
          detail: file + ": " + missing + " of its " + total + " patterns are not among those asked for"
        }]
      }]
    }))
    for (const asked of requested) {
      const targets = new Set(expand(asked))
      for (const candidate of perJob.flat()) {
        expect(covers(pattern(asked), pattern(candidate))).toBe(
          expand(candidate).every((item) => targets.has(item))
        )
      }
    }
  })
})
