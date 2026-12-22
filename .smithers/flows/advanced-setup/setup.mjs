import {
  accessSync, constants, lstatSync, mkdirSync,
  readdirSync, readFileSync, linkSync, renameSync, statSync,
  unlinkSync, writeFileSync
} from "node:fs"
import { dirname, join, isAbsolute } from "node:path"
import { createHash, randomBytes } from "node:crypto"

import { planHook } from "./hooks.mjs"

const OWNER_TAG = "managed-by-smithers-advanced-setup"
const SKILL_REL = "skills/smithers/SKILL.md"
function parseTarget(target) {
  if (target === "claude") return { client: "claude", profile: null, label: target }
  if (target === "codex") return { client: "codex", profile: null, label: target }
  if (target === "codex-default") return { client: "codex", profile: "codex-default", label: target }
  if (/^claude-[A-Za-z0-9][A-Za-z0-9_-]*$/.test(target))
    return { client: "claude", profile: target, label: target }
  if (/^codex-[A-Za-z0-9][A-Za-z0-9_-]*$/.test(target))
    return { client: "codex", profile: target, label: target }
  return null
}

function configDirFor(parsed, home, accountsDir) {
  if (parsed.client === "claude" && parsed.profile === null)
    return join(home, ".claude")
  if (parsed.client === "codex" && (parsed.profile === null || parsed.profile === "codex-default"))
    return join(home, ".codex")
  return join(accountsDir, parsed.profile)
}

function findExecutable(name, pathString) {
  for (const dir of pathString.split(":")) {
    if (!isAbsolute(dir)) continue
    const full = join(dir, name)
    try {
      accessSync(full, constants.X_OK)
      if (statSync(full).isFile()) return full
    } catch { /* not here */ }
  }
  return null
}

// Walk from the trusted root down. Never follow a link to another account, read
// a device or pipe, or treat an access error as permission to create a file.
function inspect(path, root, directory = false) {
  if (path !== root && !inspect(dirname(path), root, true)) return false
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat) return false
  if (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1) throw new Error("unsafe path")
  return true
}

function read(path, root) {
  if (!inspect(path, root)) return null
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(path))
}

function commit({ file, before, next }, root) {
  if (next === undefined) return
  if (read(file, root) !== before) throw new Error("changed during setup")
  if (next === null) return unlinkSync(file)
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const tmp = file + "." + randomBytes(8).toString("hex") + ".tmp"
  try {
    writeFileSync(tmp, next, { mode: 0o600, flag: "wx" })
    if (before === null) linkSync(tmp, file)
    else {
      if (read(file, root) !== before) throw new Error("changed during setup")
      renameSync(tmp, file)
    }
  } finally {
    if (lstatSync(tmp, { throwIfNoEntry: false })) unlinkSync(tmp)
  }
}

// Preserve the YAML header. A marker alone cannot tell an older installation
// from a user's edited copy. Check the entire body before updating or removing.
function stamp(body) {
  return body + "\n<!-- " + OWNER_TAG + " " + createHash("sha256").update(body).digest("hex") + " -->\n"
}

function planSkill(current, skill, parsed, mode) {
  const profile = parsed.profile
  const binding = profile
    ? "\n## Smithers account\n\nFor this profile append @" + profile +
      " to compatible " + (parsed.client === "claude" ? "claude-code:" : "codex:") +
      " seats. Keep the full model ID and respect explicit account pins.\n"
    : ""
  const desired = stamp(skill + binding)
  if (current !== null && current !== stamp(current.slice(0, current.lastIndexOf("\n<!-- " + OWNER_TAG)))) {
    return { status: "conflict", changes: [], detail: "Personal or edited skill preserved" }
  }
  if (mode === "verify") {
    if (current !== desired) return { status: "missing", changes: [], detail: "Skill missing or outdated" }
    return { status: "verified", changes: [], detail: "Skill current" }
  }
  if (mode === "undo" && current !== null) {
    return { status: "undone", changes: ["remove " + SKILL_REL], next: null }
  }
  if (mode === "undo" || current === desired) return { status: "unchanged", changes: [] }
  return {
    status: mode === "apply" ? "applied" : "previewed",
    changes: [(current === null ? "install " : "update ") + SKILL_REL + (profile ? " @" + profile : "")],
    next: mode === "apply" ? desired : undefined
  }
}

function discover(home, accountsDir, path) {
  const rows = []
  function add(target, client) {
    const installed = findExecutable(client, path)
    rows.push({
      target, status: installed ? "discovered" : "absent", changes: [],
      detail: installed ? "Available on PATH" : client + " not on PATH"
    })
  }
  for (const client of ["claude", "codex"]) add(client, client)
  try {
    if (inspect(join(home, ".codex"), home, true)) add("codex-default", "codex")
    if (inspect(accountsDir, accountsDir.startsWith(home + "/") ? home : "/", true)) {
      for (const entry of readdirSync(accountsDir, { withFileTypes: true })) {
        const parsed = parseTarget(entry.name)
        if (entry.isDirectory() && parsed?.profile && entry.name !== "codex-default") add(entry.name, parsed.client)
      }
    }
  } catch {
    rows.push({ target: "accounts", status: "manual", changes: [], detail: "Check profile paths and permissions" })
  }
  return rows
}

function configure(parsed, mode, hooks, { home, accountsDir, path, skill }) {
  const configDir = configDirFor(parsed, home, accountsDir)
  const named = parsed.profile && parsed.profile !== "codex-default"
  const root = named && !configDir.startsWith(home + "/") ? "/" : home
  if (mode !== "undo" && !findExecutable(parsed.client, path)) {
    return { status: "absent", changes: [], detail: parsed.client + " not on PATH" }
  }
  if (!inspect(configDir, root, true) && named) {
    return { status: "manual", changes: [], detail: "Create the named profile with its own CLI first" }
  }
  const location = named ? "$SMITHERS_ACCOUNTS_DIR/" + parsed.profile : "~/." + parsed.client
  const file = join(configDir, SKILL_REL)
  const before = read(file, root)
  const plans = [{ file, before, ...planSkill(before, skill, parsed, mode) }]
  if (hooks) {
    const name = parsed.client === "claude" ? "settings.json" : "hooks.json"
    const file = join(configDir, name)
    const before = read(file, root)
    const hook = planHook(before, mode)
    plans.push({ ...hook, file, before, changes: hook.changes.map((change) => name + " " + change) })
  }
  const detail = [location, ...plans.map((plan) => plan.detail)].filter(Boolean).join(" · ")
  const status = ["conflict", "failed", "missing", "applied", "undone", "previewed", "verified"]
    .find((state) => plans.some((plan) => plan.status === state)) ?? "unchanged"
  if (status === "conflict") return { status, changes: [], detail }
  const changes = []
  try {
    for (const plan of plans) {
      commit(plan, root)
      changes.push(...plan.changes)
    }
    return { status, changes, detail }
  } catch {
    return { status: "failed", changes, detail: location + " · Check permissions and retry after preview" }
  }
}

export function runSetup(options, context) {
  const { mode = "preview", targets = [], hooks = false } = options
  const { home, accountsDir, path, skill } = context
  if (!isAbsolute(home) || !isAbsolute(accountsDir) || !skill.trim() ||
      !["preview", "apply", "verify", "undo"].includes(mode) || typeof hooks !== "boolean") {
    throw new Error("Invalid Advanced Setup input")
  }
  if (targets.length === 0) return discover(home, accountsDir, path)
  return [...new Set(targets)].map((target) => {
    const parsed = parseTarget(target)
    if (!parsed) return { target, status: "unsupported", changes: [], detail: "Configure this client manually" }
    if (["codex", "codex-default"].includes(target) &&
        targets.includes("codex") && targets.includes("codex-default")) {
      return { target, status: "conflict", changes: [], detail: "Select only one alias for ~/.codex" }
    }
    try {
      return { target, ...configure(parsed, mode, hooks, context) }
    } catch {
      return { target, status: "conflict", changes: [], detail: "Check for symlinks, file types or unreadable files" }
    }
  })
}
