// Run from any directory with the pinned Lean. --write is the only mode that changes the fixture.
import { deepStrictEqual, ok, strictEqual } from "node:assert"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

const root = import.meta.dirname
const read = (name) => readFileSync(join(root, name), "utf8").replaceAll("\r\n", "\n")
const fixture = join(root, "../../../worker/test/fixtures/cas-cobuild.json")
const discovered = readdirSync(root).filter((f) => f.endsWith(".lean") && f !== "Main.lean").sort()
const models = ["CasStore.lean", "CobuildLease.lean"]
deepStrictEqual([...models].sort(), discovered, "Model list must match .lean files in spec/lean/cas_cobuild")
const files = [...models, "Main.lean", "lean-toolchain", "lakefile.toml", "check.mjs"]
const digest = (data) => createHash("sha256")
  .update(JSON.stringify([files.map((name) => [name, read(name)]), data])).digest("hex")

const mode = process.argv[2]
const lean = process.env.LEAN ?? "lean"
const run = (...args) => execFileSync(lean, args, {
  cwd: root, encoding: "utf8", timeout: 120000, env: { ...process.env, LEAN_PATH: out }
})
const out = mkdtempSync(join(tmpdir(), "build-infra-cas-cobuild-spec-"))
try {
  if (mode !== "--write") {
    const { sha256, ...data } = JSON.parse(readFileSync(fixture, "utf8"))
    strictEqual(
      digest(data),
      sha256,
      "Stale cas-cobuild fixture. Run node packages/smithers/build/infra/spec/lean/cas_cobuild/check.mjs --write"
    )
  }
  let version
  try {
    version = run("--version")
  } catch (error) {
    // The regular Vitest suite still checks fixture integrity and production equivalence on hosts without Lean.
    if (mode !== "--test" || error.code !== "ENOENT" || process.env.LEAN) throw error
    console.log("Lean unavailable. Verified cas-cobuild fixture integrity only.")
  }
  if (version) {
    ok(version.includes("version " + read("lean-toolchain").trim().split(":v")[1] + ","), version)
    const checks = []
    const imports = []
    for (const file of models) {
      const name = file.slice(0, -5)
      imports.push("import " + name)
      const source = read(file)
      ok(!/\b(?:axiom|sorry|admit|native_decide)\b/.test(source), file)
      const proofs = [...source.matchAll(/^theorem (\w+)/gm)]
      ok(proofs.length > 0 && proofs.length === source.match(/\btheorem\b/g).length, file)
      for (const [, proof] of proofs) checks.push("#print axioms " + name + "." + proof)
      run("-DwarningAsError=true", "-o", join(out, name + ".olean"), file)
    }
    const audit = join(out, "Audit.lean")
    writeFileSync(audit, [...imports, ...checks].join("\n") + "\n")
    const axioms = run(audit).trim().split("\n")
    strictEqual(axioms.length, checks.length)
    for (const line of axioms) {
      if (line.endsWith("does not depend on any axioms")) continue
      const used = line.match(/depends on axioms: \[(.+)\]$/)?.[1].split(", ")
      ok(used?.every((a) => ["propext", "Classical.choice", "Quot.sound"].includes(a)), line)
    }
    const data = {}
    for (const line of run("-DwarningAsError=true", "--run", "Main.lean").trim().split("\n")) {
      const [name, ...items] = line.split(" ")
      const values = JSON.parse(items.join(" "))
      ok(values.length > 0 && values.every(Number.isSafeInteger), name)
      const rows = []
      for (const value of values) {
        const last = rows.at(-1)
        if (last && last.length + String(value).length < 104) rows[rows.length - 1] += " " + value
        else rows.push(String(value))
      }
      data[name] = rows
    }
    deepStrictEqual(Object.keys(data), models.map((f) => f.slice(0, -5).toLowerCase()))
    const result = { sha256: digest(data), ...data }
    if (mode === "--write") {
      mkdirSync(dirname(fixture), { recursive: true })
      writeFileSync(fixture, JSON.stringify(result, null, 2) + "\n")
    } else {
      deepStrictEqual(JSON.parse(readFileSync(fixture, "utf8")), result)
    }
    console.log(`Verified ${checks.length} proofs and ${models.length} reference tables`)
  }
} finally {
  rmSync(out, { recursive: true, force: true })
}
