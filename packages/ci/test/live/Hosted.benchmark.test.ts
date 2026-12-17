import { performance } from "node:perf_hooks"
import { expect, it } from "vitest"
import { hostedFiles } from "../../src/live/Hosted.ts"

it.each([1000, 10000, 100000])("bounds a hosted workflow for %i tracked files", (count) => {
  const files = Array.from(
    { length: count },
    (_, index) => index % 100 === 0 ? `pkg/${index}/PACKAGE.ts` : `pkg/${index}/nested/source.ts`
  )
  const expected = Math.min(8, Math.ceil(Math.sqrt(count / 100)))
  const warmPlanningMs: Array<number> = []
  let bytes = 0
  for (let sample = 0; sample < 11; sample++) {
    const start = performance.now()
    const output = hostedFiles({ workspace: true, files, packageJson: undefined })
    if (sample !== 0) warmPlanningMs.push(performance.now() - start)
    bytes = Buffer.byteLength(JSON.stringify(output))
    expect(bytes).toBeLessThan(4096)
    expect(output[0]!.content.match(/CiJob\.make\(/g)).toHaveLength(expected)
  }
  process.stdout.write(JSON.stringify({ files: count, machines: expected, bytes, warmPlanningMs }) + "\n")
})
