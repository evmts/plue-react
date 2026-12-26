/**
 * Does one file do the user's whole job on a machine nobody prepared?
 *
 *   bun bench/portability.ts APPS_DIR BWRAP NO_USERNS WORK_DIR > results/portability.json
 *
 * APPS_DIR holds app-today, app-current and app-native from scripts/build.ts.
 * A cell passes only when the run completes after approval and each step ran
 * exactly once.
 */
import { mkdirSync, mkdtempSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { emptyRoot, inEmptyRoot, type Outcome, run, withoutNamespaces } from "./environments.ts"

const [apps, bwrap, noUserns, base] = process.argv.slice(2).map((path) => resolve(path)) as [string, string, string, string]
mkdirSync(base, { recursive: true })
const variants = ["today", "current", "native"] as const

const system = "/usr/bin:/bin"
const machine = (path: string, wrap = (argv: ReadonlyArray<string>) => argv) => async (app: string) => {
  const home = mkdtempSync(join(base, "clean-"))
  const work = join(home, "work")
  const env = { PATH: path, HOME: home, TMPDIR: join(home, "tmp") }
  mkdirSync(env.TMPDIR)
  return (verb: string) => run(wrap([app, verb, work]), { env, cwd: home })
}
const container = (extra: ReadonlyArray<string>, user?: string) => async (app: string) => {
  const root = emptyRoot(base, app, extra)
  return (verb: string) => run(inEmptyRoot(root, [verb, "/work"], user), { env: { PATH: system, HOME: "/tmp" } })
}
const environments = {
  "stock Linux, nothing installed": machine(system),
  "stock Linux with bubblewrap": machine(`${dirname(bwrap)}:${system}`),
  "with bubblewrap, user namespaces refused": machine(
    `${dirname(bwrap)}:${system}`,
    (argv) => withoutNamespaces(noUserns, argv)
  ),
  "empty root filesystem, app is pid 1": container([]),
  "empty root filesystem with bubblewrap": container([bwrap]),
  "empty root filesystem, unprivileged user": container([], "65534:65534")
}

const reason = (outcome: Outcome): string => {
  const line = outcome.out.trim().split("\n").at(-1) ?? ""
  let detail = outcome.err.trim().split("\n").find((text) => /error|cannot|refus|denied|not found/i.test(text)) ?? ""
  try {
    const report = JSON.parse(line)
    detail = report.result ?? `status ${report.status}`
  } catch {}
  return `exit ${outcome.signal ?? outcome.code}: ${detail}`.replaceAll(base, "<work>").slice(0, 330)
}

const cells: Array<Record<string, unknown>> = []
for (const [environment, prepare] of Object.entries(environments)) {
  for (const variant of variants) {
    const drive = await prepare(join(apps, `app-${variant}`))
    const started = await drive("start")
    const approved = await drive("approve")
    let pass = false
    try {
      const report = JSON.parse(approved.out.trim().split("\n").at(-1)!)
      pass = report.status === "completed" && report.result === "build done | approved by a person | publish done" &&
        JSON.stringify(report.executions) === `["build","publish"]`
    } catch {}
    cells.push({ environment, variant, pass, ...pass ? {} : { start: reason(started), approve: reason(approved) } })
    console.error(`${pass ? "PASS" : "FAIL"}  ${variant.padEnd(8)} ${environment}${pass ? "" : `\n        ${reason(started)}`}`)
  }
}
console.log(JSON.stringify({ kernel: (await run(["/usr/bin/uname", "-r"])).out.trim(), bun: Bun.version, cells }, null, 2))
