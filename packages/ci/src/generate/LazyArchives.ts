/**
 * Keep observed output archives out of the hot records cache. The runner
 * names producers it would restore before executing any command. Each payload
 * is transferred at most once per content digest and verified before use.
 *
 * @since 1.0.0
 */

import * as Yaml from "./Yaml.vibe"

const step = (entries: ReadonlyArray<Yaml.Entry>) => Yaml.item(Yaml.mapping(entries))

// Run this in the trusted workflow, never as a step of the imported job.
// Cache keys and file names leaving this program are strictly hexadecimal.
const helper = (op: string, slots: number, node: string) =>
  [
    node + " --input-type=module <<'SMITHERS_ARCHIVES'",
    "import {createHash} from \"node:crypto\"",
    "import {createReadStream} from \"node:fs\"",
    "import * as fs from \"node:fs/promises\"",
    "import {join} from \"node:path\"",
    "const state = join(process.env.RUNNER_TEMP, \"smithers-ci\")",
    "const index = join(state, \"archive-index\")",
    "const kept = join(state, \"kept\")",
    "const folder = join(state, \"payloads\")",
    "const request = join(state, \"archive-request\")",
    "const valid = name => /^[0-9a-f]{32}-[0-9a-f]{64}$/.test(name)",
    "const emit = line => fs.appendFile(process.env.GITHUB_OUTPUT, line+\"\\n\")",
    "const suffixes = [\".json\", \".tar\", \".machine.tar\"]",
    "const digest = async (dir, name) => {",
    "  const hash = createHash(\"sha256\").update(name)",
    "  for (const suffix of suffixes) {",
    "    const path = join(dir, name+suffix)",
    "    const stat = await fs.lstat(path).catch(() => null)",
    "    if (!stat && suffix === \".machine.tar\") continue",
    "    if (!stat?.isFile()) throw Error(\"Incomplete producer archive\")",
    "    hash.update(suffix+\":\"+stat.size+\":\")",
    "    for await (const chunk of createReadStream(path)) hash.update(chunk)",
    "  }",
    "  return hash.digest(\"hex\")",
    "}",
    "await fs.mkdir(index,{recursive:true})",
    "await fs.mkdir(kept,{recursive:true})",
    "const known = async name => (await fs.readFile(join(index,name),\"utf8\").catch(() => \"\"))",
    "const file = async (dir, name, target) => {",
    "  for (const suffix of suffixes) {",
    "    const path = join(dir,name+suffix)",
    "    if (suffix === \".machine.tar\" && !await fs.lstat(path).catch(() => null)) continue",
    "    await fs.link(path,join(target,name+suffix))",
    "  }",
    "}",
    "const operation = \"" + op + "\"",
    "const limit = " + slots,
    "if (operation === \"save\") {",
    "  let slot = 0",
    "  for (const path of (await fs.readdir(kept)).sort()) {",
    "    if (!path.endsWith(\".json\") || slot >= limit) continue",
    "    const name = path.slice(0,-5)",
    "    if (!valid(name)) continue",
    "    try {",
    "      const key = await digest(kept,name)",
    "      if (key === await known(name)) continue",
    "      const target = join(folder,key)",
    "      await fs.mkdir(target,{recursive:true})",
    "      await file(kept,name,target)",
    "      await fs.writeFile(join(index,name),key)",
    "      await emit(\"d\"+(slot++)+\"=\"+key)",
    "    } catch { console.log(\"Keeping this producer local.\") }",
    "  }",
    "} else {",
    "  const wanted = JSON.parse(await fs.readFile(request,\"utf8\"))",
    "  if (!Array.isArray(wanted) || !wanted.every(n => typeof n === \"string\" && valid(n))) throw Error(\"Bad request\")",
    "  for (const [slot,name] of wanted.slice(0,limit).entries()) {",
    "    const key = await known(name)",
    "    if (!/^[a-f0-9]{64}$/.test(key)) continue",
    "    if (operation === \"request\") { await emit(\"d\"+slot+\"=\"+key); continue }",
    "    try {",
    "      const source = join(folder,key)",
    "      if (await digest(source,name) !== key) throw Error(\"Bad digest\")",
    "      await file(source,name,kept)",
    "    } catch {",
    "      await fs.unlink(join(index,name)).catch(() => {})",
    "      for (const s of suffixes) await fs.unlink(join(kept,name+s)).catch(() => {})",
    "      console.log(\"Missing or invalid producer archive. Rebuilding.\")",
    "    }",
    "  }",
    "}",
    "SMITHERS_ARCHIVES"
  ].join("\n") + "\n"

/**
 * Build a bounded set of lookup steps. A miss, eviction, corrupt blob or
 * excess producer falls back to the executor's ordinary rebuild behavior.
 *
 * @category rendering
 * @since 1.0.0
 */
export const lazySteps = (
  action: string,
  command: string,
  environment: Yaml.Mapping,
  count: number,
  condition: string,
  node: string = "node"
): ReadonlyArray<Yaml.Item> => {
  const slots = Math.min(count, 8)
  const deferred = "${{ steps.inspect.outputs.defer == 'true' }}"
  const transfer = (op: "restore" | "save", index: number) => {
    const field = "steps." + (op === "restore" ? "inspect" : "stage") + ".outputs.d" + index
    const digest = "${{ " + field + " }}"
    return step([
      Yaml.entry("if", "${{ " + field + " != '' }}"),
      Yaml.entry("uses", action.replace("/cache@", "/cache/" + op + "@")),
      Yaml.entry("continue-on-error", true),
      Yaml.entry(
        "with",
        Yaml.mapping([
          Yaml.entry("path", "${{ runner.temp }}/smithers-ci/payloads/" + digest),
          Yaml.entry("key", "smthrs-archive-v1-" + digest)
        ])
      )
    ])
  }
  const request = "\"$RUNNER_TEMP/smithers-ci/archive-request\""
  return [
    step([
      Yaml.entry("name", "Run checks with local records first"),
      Yaml.entry("id", "inspect"),
      Yaml.entry("shell", "bash"),
      Yaml.entry(
        "run",
        [
          "set -euo pipefail",
          "if test -e " + request + "; then exit 1; fi",
          "SMITHERS_CI_ARCHIVE_PROBE=1 " + command + " || {",
          "  status=$?",
          "  test -f " + request + " || exit \"$status\"",
          "  echo \"defer=true\" >> \"$GITHUB_OUTPUT\"",
          helper("request", slots, node),
          "}",
          ""
        ].join("\n")
      ),
      Yaml.entry("env", environment)
    ]),
    ...Array.from({ length: slots }, (_, i) => transfer("restore", i)),
    step([
      Yaml.entry("name", "Verify requested outputs and run remaining checks"),
      Yaml.entry("if", deferred),
      Yaml.entry("shell", "bash"),
      Yaml.entry("run", helper("verify", slots, node) + command),
      Yaml.entry("env", environment)
    ]),
    step([
      Yaml.entry("name", "Index newly produced outputs"),
      Yaml.entry("if", condition),
      Yaml.entry("id", "stage"),
      Yaml.entry("shell", "bash"),
      Yaml.entry("run", helper("save", slots, node))
    ]),
    ...Array.from({ length: slots }, (_, i) => transfer("save", i))
  ]
}
