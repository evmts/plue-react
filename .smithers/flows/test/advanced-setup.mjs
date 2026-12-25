import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { runSetup } from "../advanced-setup/setup.mjs"

function fixture(t) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "smithers-setup-")))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const accountsDir = join(home, "profiles")
  const path = join(home, "bin")
  mkdirSync(path)
  for (const client of ["claude", "codex"]) symlinkSync(process.execPath, join(path, client))
  const skill = "---\nname: smithers\ndescription: Test skill\n---\n# Smithers\n"
  const profile = (target) => join(accountsDir, target)
  for (const name of ["codex-dev", "codex-2", "claude-team", "ignored@example.org"]) {
    mkdirSync(profile(name), { recursive: true })
  }
  const run = (mode, targets, hooks = false) =>
    runSetup({ mode, targets, hooks }, { home, accountsDir, path, skill })
  return { home, path, profile, run }
}

const skillFile = (dir) => join(dir, "skills", "smithers", "SKILL.md")
const read = (file) => readFileSync(file, "utf8")
const json = (file) => JSON.parse(read(file))

test("Advanced Setup discovers names only, scopes changes and runs both SessionStart commands", (t) => {
  const { home, profile, run } = fixture(t)
  const targets = ["codex-dev", "claude-team"]
  const before = readdirSync(home, { recursive: true })
  const inventory = run("preview", [])
  for (const target of [...targets, "codex-2", "codex", "claude"]) {
    assert.ok(inventory.some((row) => row.target === target))
  }
  assert.doesNotMatch(JSON.stringify(inventory), /ignored@example/)
  assert.deepEqual(readdirSync(home, { recursive: true }), before)
  const files = [join(profile("codex-dev"), "hooks.json"), join(profile("claude-team"), "settings.json")]
  const existing = { hooks: [{ type: "command", command: "false" }] }
  const original = { hooks: { SessionStart: [existing] }, model: "pinned-model", env: { PRIVATE: "unreported" } }
  for (const file of files) writeFileSync(file, JSON.stringify(original))
  const plan = run("preview", targets, true)
  assert.ok(plan.every((row) => row.changes.length > 0))
  for (const file of files) assert.equal(read(file), JSON.stringify(original))
  const applied = run("apply", targets, true)
  const again = run("apply", targets, true)
  const checked = run("verify", targets, true)
  assert.deepEqual(checked.map((row) => row.status), ["verified", "verified"])
  assert.doesNotMatch(JSON.stringify([plan, applied, again, checked]), /unreported|pinned-model/)
  assert.ok(again.every((row) => row.changes.length === 0))
  for (const [i, file] of files.entries()) {
    const config = json(file)
    assert.equal(config.model, original.model)
    assert.deepEqual(config.hooks.SessionStart[0], existing)
    assert.equal(config.hooks.SessionStart.length, 2)
    const { command } = config.hooks.SessionStart[1].hooks[0]
    // Supply the full event without a writer racing the short-lived shell.
    const event = join(home, "session-start.json")
    writeFileSync(event, '{"hook_event_name":"SessionStart","private":"unreported"}')
    const input = openSync(event, "r")
    let output
    try {
      output = execFileSync("/bin/sh", ["-c", command], {
        stdio: [input, "pipe", "pipe"],
        env: { HOME: home, PATH: "/usr/bin:/bin" },
        encoding: "utf8"
      })
    } finally {
      closeSync(input)
    }
    assert.equal(JSON.parse(output).hookSpecificOutput.hookEventName, "SessionStart")
    assert.match(output, /smithers/i)
    assert.doesNotMatch(output, /unreported/)
    const content = read(skillFile(profile(targets[i])))
    assert.match(content, new RegExp(targets[i]))
    assert.ok(!content.includes(targets[1 - i]))
  }
  assert.deepEqual(readdirSync(profile("codex-2")), [])
  for (const name of [".claude", ".codex"]) assert.equal(existsSync(join(home, name)), false)
  unlinkSync(skillFile(profile("codex-dev")))
  run("apply", ["codex-dev"], true)
  assert.ok(existsSync(skillFile(profile("codex-dev"))))
  run("undo", targets, true)
  for (const file of files) assert.deepEqual(json(file), original)
  for (const name of targets) assert.equal(existsSync(skillFile(profile(name))), false)
})

test("Advanced Setup keeps conflicting files and unknown or missing clients untouched", (t) => {
  const { home, path, profile, run } = fixture(t)
  const file = skillFile(profile("codex-dev"))
  mkdirSync(join(profile("codex-dev"), "skills/smithers"), { recursive: true })
  writeFileSync(file, "user skill")
  const settings = join(profile("claude-team"), "settings.json")
  writeFileSync(settings, "{broken: private-value")
  unlinkSync(join(path, "codex"))
  const rows = run("apply", ["codex-2", "claude-team", "claude-unknown", "other"], true)
  assert.deepEqual(rows.map((row) => row.status), ["absent", "conflict", "manual", "unsupported"])
  assert.doesNotMatch(JSON.stringify(rows), /private-value/)
  assert.deepEqual(readdirSync(profile("codex-2")), [])
  assert.equal(read(settings), "{broken: private-value")
  assert.equal(existsSync(profile("claude-unknown")), false)
  symlinkSync(process.execPath, join(path, "codex"))
  for (const mode of ["apply", "undo"]) run(mode, ["codex-dev"], true)
  assert.equal(read(file), "user skill")
  symlinkSync(home, join(profile("codex-2"), "skills"))
  run("apply", ["codex-2"])
  assert.equal(existsSync(join(home, "smithers")), false)
})

test("Advanced Setup repairs interrupted installs, honors codex-default and keeps hooks opt-in", (t) => {
  const { home, run, path } = fixture(t)
  const dir = join(home, ".codex")
  mkdirSync(dir)
  const file = join(dir, "hooks.json")
  const setting = join(dir, "config.toml")
  writeFileSync(setting, 'model = "pinned"\n')
  const target = ["codex-default"]
  assert.equal(run("verify", target)[0].status, "missing")
  assert.equal(run("apply", [...target, "codex"])[0].status, "conflict")
  assert.equal(run("apply", target)[0].status, "applied")
  assert.equal(existsSync(file), false)
  assert.equal(run("verify", target, true)[0].status, "missing")
  assert.match(read(skillFile(dir)), /^---\nname: smithers/)
  assert.match(read(skillFile(dir)), /@codex-default/)
  writeFileSync(file, '{"hooks":{"SessionStart":{}}}')
  assert.equal(run("apply", target, true)[0].status, "conflict")
  assert.deepEqual(json(file), { hooks: { SessionStart: {} } })
  unlinkSync(file)
  assert.equal(run("apply", target, true)[0].status, "applied")
  assert.equal(run("verify", target, true)[0].status, "verified")
  unlinkSync(join(path, "codex"))
  assert.equal(run("undo", target, true)[0].status, "undone")
  assert.equal(run("undo", target, true)[0].status, "unchanged")
  assert.equal(read(setting), 'model = "pinned"\n')
})

test("Advanced Setup preserves edits, similar commands and unrelated hooks", (t) => {
  const { profile, run } = fixture(t)
  const target = ["claude-team"]
  const dir = profile(target[0])
  const file = join(dir, "settings.json")
  const group = { hooks: [{ type: "command", command: "echo '[smithers] mine'" }] }
  const config = { hooks: { SessionStart: [group], Stop: [group] } }
  writeFileSync(file, JSON.stringify(config))
  run("apply", target, true)
  const installed = read(skillFile(dir))
  const modified = "edited\n" + installed
  writeFileSync(skillFile(dir), modified)
  for (const mode of ["apply", "verify", "undo"]) {
    assert.equal(run(mode, target, true)[0].status, "conflict")
    assert.equal(read(skillFile(dir)), modified)
  }
  writeFileSync(skillFile(dir), installed)
  run("undo", target, true)
  assert.deepEqual(json(file), config)
})
