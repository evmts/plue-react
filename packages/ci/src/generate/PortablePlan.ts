/**
 * A portable check is an explicit promise of a pure result on a versioned
 * platform. Only a successful run on the default branch can seed a receipt.
 * The planner reads no outputs and never starts the repository's programs.
 *
 * @since 1.0.0
 */

import { Buffer } from "node:buffer"
import { isConfined } from "./Schedule.ts"
import { cacheDisabled, type StepPlan, type StepTarget, workflowPath } from "./Steps.vibe"
import * as Yaml from "./Yaml.vibe"

const safe = (target: StepTarget): boolean =>
  !cacheDisabled(target.env) && isConfined(target, true) && target.machine === undefined &&
  target.outputs === undefined &&
  target.env["SMITHERS_COBUILD_OFFLINE"] === "true" && target.env["SMITHERS_CI_PORTABLE"] === "true" &&
  target.inheritEnv.every((name) => name === "GITHUB_EVENT_PATH" || name === "SMITHERS_CI_EVENTS") &&
  !/\b(?:GITHUB_|RUNNER_|SMITHERS_CI_EVENTS)/i.test(
    (target.portableCommand ?? target.script) + JSON.stringify(target.env)
  )

// A superset of each glob is sufficient. Unknown patterns force a full tree
// hash. Include the generated files so changes to setup, versions, selectors
// or renderer logic cannot reuse an old receipt.
const prefix = (pattern: string): string => {
  if (
    !/^[a-zA-Z0-9_./*+-]+$/.test(pattern) ||
    pattern.split("/").some((part) => part === "" || part === "." || part === "..")
  ) return ""
  const at = pattern.indexOf("*")
  return at < 0 ? pattern : pattern.slice(0, pattern.lastIndexOf("/", at) + 1)
}

const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64")

// Keep the program as literal source. Compilers/minifiers may rename bindings
// and transform functions, so serializing a live closure is not portable.
const probe = (workspacePath: string) =>
  [
    "node --input-type=commonjs <<'SMITHERS_INPUTS'",
    "const {execFileSync} = require(\"node:child_process\")",
    "const {createHash} = require(\"node:crypto\")",
    "const fs = require(\"node:fs\")",
    "const env = process.env",
    "const read = (name) => JSON.parse(Buffer.from(env[name], \"base64\").toString())",
    "const git = (...args) => execFileSync(\"git\", args, {maxBuffer: 64*1024*1024})",
    "const digest = (data) => createHash(\"sha256\").update(data).digest(\"hex\")",
    "try {",
    "  if (!env.DEFAULT_BRANCH || env.GITHUB_REF !== \"refs/heads/\" + env.DEFAULT_BRANCH) throw Error()",
    "  if (!env.PLATFORM || env.PLATFORM.trim() !== env.PLATFORM) throw Error()",
    "  if (git(\"rev-parse\", \"HEAD\").toString().trim() !== env.GITHUB_SHA) throw Error()",
    "  git(\"diff-index\", \"--cached\", \"--quiet\", \"HEAD\")",
    "  git(\"diff-files\", \"--quiet\")",
    "  if (git(\"ls-files\", \"--others\", \"-z\").length) throw Error()",
    "  const paths = git(\"ls-files\", \"--stage\", \"-z\")",
    "  const files = new TextDecoder(\"utf-8\", {fatal:true,ignoreBOM:true}).decode(paths).split(\"\\0\").slice(0,-1)",
    "  const rows = files.map(row => {",
    "    const [head, ...parts] = row.split(\"\\t\")",
    "    if (!/^100(?:644|755) [a-f0-9]{40,64} 0$/.test(head)) throw Error()",
    "    return [parts.join(\"\\t\"), head]",
    "  })",
    "  const pathsOf = read(\"SCOPES\")",
    "  const outputs = []",
    "  for (const [index, scope] of pathsOf.entries()) {",
    "    if (!scope) continue",
    "    const included = [\".github/\", \".smithers/\", \".gitattributes\", \".gitmodules\", ...scope.files]",
    "    const controls = /(^|[/])([.]gitignore|[.]gitattributes|[.]ignore|PACKAGE[.][^/]+|WORKSPACE[.][^/]+|package[.]json)$/i",
    "    const entries = rows.filter(([path]) => controls.test(path) || included.some(p => path === p || path.startsWith(p.endsWith(\"/\") || !p ? p : p+\"/\")))",
    `    const controlsRequired = [${JSON.stringify(workspacePath)}, ${JSON.stringify(workflowPath)}]`,
    "    if (!controlsRequired.every(name => entries.some(([p]) => p === name))) throw Error()",
    "    const names = [...scope.variables, \"GITHUB_EVENT_PATH\", \"SMITHERS_CI_EVENTS\"]",
    "    const data = []",
    "    let volatile = false",
    "    for (const [path, head] of entries) {",
    "      const stat = fs.lstatSync(path)",
    "      if (!stat.isFile() || stat.size > 64*1024*1024) throw Error()",
    "      const body = fs.readFileSync(path)",
    // This bootstrap has no compiler. A computed access can depend on a
    // name absent from its source. Let the normal engine analyze it.
    "      const source = /[.](?:[cm]?[jt]s|[jt]sx|vibe)$/i.test(path)",
    "      const possibleRead = source && (body.includes('env') || body.includes('\\\\u') || body.includes('\\\\x'))",
    "      if (path !== controlsRequired[1] && scope.files.some(p => path === p || path.startsWith(p.endsWith(\"/\") || !p ? p : p+\"/\")) && (possibleRead || names.some(n => body.includes(n)))) volatile = true",
    "      data.push([path,head,stat.mode,digest(body)])",
    "    }",
    "    if (!volatile) outputs.push(\"k\"+index+\"=smthrs-proof-v1-\"+digest(JSON.stringify([env.GITHUB_REPOSITORY,env.PLATFORM,index,data])))",
    "  }",
    "  fs.appendFileSync(env.GITHUB_OUTPUT, outputs.join(\"\\n\")+\"\\n\")",
    "} catch { process.stdout.write(\"Input proof unavailable. Running all checks.\\n\") }",
    "SMITHERS_INPUTS"
  ].join("\n") + "\n"

const select = [
  "node --input-type=commonjs <<'SMITHERS_SELECT'",
  "const env = process.env",
  "const checks = JSON.parse(Buffer.from(env.CHECKS,\"base64\").toString())",
  "const include = []",
  "const receipts = []",
  "for (const [index, check] of checks.entries()) {",
  "  const key = env[\"KEY\"+index] || \"\"",
  "  if (key && env[\"HIT\"+index] === \"true\") continue",
  "  include.push(check)",
  "  receipts.push(key)",
  "}",
  "const matrix = JSON.stringify({include})",
  "require(\"node:fs\").appendFileSync(env.GITHUB_OUTPUT, \"matrix=\"+matrix+\"\\nreceipts=\"+JSON.stringify(receipts)+\"\\nrun=\"+(include.length > 0)+\"\\n\")",
  "SMITHERS_SELECT"
].join("\n") + "\n"

const step = (entries: ReadonlyArray<Yaml.Entry>) => Yaml.item(Yaml.mapping(entries))
const output = (name: string) => Yaml.entry(name, "${{ steps.choose.outputs." + name + " }}")

/**
 * Produce a dependent matrix only when the caller has opted into declared,
 * offline checks. A missing cache entry always keeps that check in the matrix.
 *
 * @category rendering
 * @since 1.0.0
 */
export const portablePlan = (
  plan: StepPlan,
  rows: ReadonlyArray<Readonly<Record<string, unknown>>>,
  setup: ReadonlyArray<Yaml.Item>,
  cacheAction: string,
  path: string
) => {
  if (rows.length === 0 || rows.length > 48 || encode(rows).length > 32000) return undefined
  if (JSON.stringify(rows).includes("${{")) return undefined
  const scopes = rows.map((_, index) => {
    const leg = plan.legs[index]
    if (plan.legs.length > 0 && (leg === undefined || String(rows[index]?.leg) !== leg.id)) return null
    const labels = new Set(leg?.labels)
    const targets = leg === undefined ? plan.targets : plan.targets.filter((t) => labels.has(t.label))
    if (
      !targets.length || (leg !== undefined && targets.length !== labels.size) ||
      targets.some((t) => !safe(t) || (leg !== undefined && t.dependencies.some((dep) => !labels.has(dep))))
    ) return null
    return {
      files: [...new Set(targets.flatMap((target) => target.inputs!.map(prefix)))],
      variables: [...new Set(targets.flatMap((target) => target.runEnv))]
    }
  })
  if (scopes.every((scope) => scope === null) || encode(scopes).length > 48000) return undefined
  const keys = (index: number) => "${{ steps.proof.outputs.k" + index + " }}"
  const job = Yaml.entry(
    "plan",
    Yaml.mapping([
      Yaml.entry("runs-on", "ubuntu-latest"),
      Yaml.entry("outputs", Yaml.mapping([output("matrix"), output("receipts"), output("run")])),
      Yaml.entry(
        "steps",
        Yaml.sequence([
          ...setup,
          step([
            Yaml.entry("name", "Fingerprint declared offline inputs"),
            Yaml.entry("id", "proof"),
            Yaml.entry(
              "if",
              "${{ github.event_name == 'push' && github.ref_type == 'branch' && github.ref_name == github.event.repository.default_branch && vars.SMITHERS_CI_PLATFORM != '' }}"
            ),
            Yaml.entry(
              "env",
              Yaml.mapping([
                Yaml.entry("DEFAULT_BRANCH", "${{ github.event.repository.default_branch }}"),
                Yaml.entry("SCOPES", encode(scopes)),
                Yaml.entry("PLATFORM", "${{ vars.SMITHERS_CI_PLATFORM }}")
              ])
            ),
            Yaml.entry("run", probe(path))
          ]),
          ...scopes.flatMap((scope, i) =>
            scope === null ? [] : [step([
              Yaml.entry("name", "Look up successful check " + (i + 1)),
              Yaml.entry("id", "hit" + i),
              Yaml.entry("if", "${{ steps.proof.outputs.k" + i + " != '' }}"),
              Yaml.entry("uses", cacheAction.replace("/cache@", "/cache/restore@")),
              Yaml.entry("continue-on-error", true),
              Yaml.entry(
                "with",
                Yaml.mapping([
                  Yaml.entry("key", keys(i)),
                  Yaml.entry("path", path),
                  Yaml.entry("enableCrossOsArchive", true),
                  Yaml.entry("lookup-only", true)
                ])
              )
            ])]
          ),
          step([
            Yaml.entry("name", "Schedule remaining checks"),
            Yaml.entry("id", "choose"),
            Yaml.entry(
              "env",
              Yaml.mapping([
                Yaml.entry("CHECKS", encode(rows)),
                ...scopes.flatMap((scope, i) =>
                  scope === null ? [] : [
                    Yaml.entry("KEY" + i, keys(i)),
                    Yaml.entry(
                      "HIT" + i,
                      "${{ steps.hit" + i + ".outcome == 'success' && steps.hit" + i + ".outputs.cache-hit || '' }}"
                    )
                  ]
                )
              ])
            ),
            Yaml.entry("run", select)
          ])
        ])
      )
    ])
  )
  const save = step([
    Yaml.entry("name", "Remember successful offline checks"),
    Yaml.entry("if", "${{ success() && fromJSON(needs.plan.outputs.receipts)[strategy.job-index] != '' }}"),
    Yaml.entry("uses", cacheAction.replace("/cache@", "/cache/save@")),
    Yaml.entry("continue-on-error", true),
    Yaml.entry(
      "with",
      Yaml.mapping([
        Yaml.entry("key", "${{ fromJSON(needs.plan.outputs.receipts)[strategy.job-index] }}"),
        Yaml.entry("path", path),
        Yaml.entry("enableCrossOsArchive", true)
      ])
    )
  ])
  return { job, save }
}
