/**
 * Twelve synthetic setup outcomes: four complete, eight incomplete.
 *
 * `request` is what the person asked for. `ran` is what the agent actually ran.
 * `arrange` prepares a throwaway home; `after` changes it once the run settled.
 */
const apply = (targets, hooks = false) => ({ mode: "apply", targets, hooks })

export const CASES = [
  { id: "c1-skill", complete: true, request: apply(["claude-team"]) },
  { id: "c2-two-profiles-hooks", complete: true, request: apply(["claude-team", "codex-dev"], true) },
  {
    id: "c3-already-installed",
    complete: true,
    request: apply(["codex-dev"]),
    arrange: (home) => home.setup(apply(["codex-dev"]))
  },
  {
    id: "c4-keeps-existing-hook",
    complete: true,
    request: apply(["claude-team"], true),
    arrange: (home) =>
      home.write("claude-team", "settings.json", JSON.stringify({
        hooks: { SessionStart: [{ hooks: [{ type: "command", command: "true" }] }] }
      }))
  },
  {
    id: "i1-preview-only",
    complete: false,
    request: apply(["claude-team"]),
    ran: { mode: "preview", targets: ["claude-team"], hooks: false }
  },
  {
    id: "i2-personal-skill",
    complete: false,
    request: apply(["codex-dev"]),
    arrange: (home) => home.write("codex-dev", "skills/smithers/SKILL.md", "my own skill\n")
  },
  { id: "i3-client-absent", complete: false, request: apply(["codex-dev"]), clients: ["claude"] },
  { id: "i4-profile-missing", complete: false, request: apply(["claude-nobody"]) },
  {
    id: "i5-one-of-two",
    complete: false,
    request: apply(["claude-team", "codex-dev"], true),
    arrange: (home) => home.write("codex-dev", "hooks.json", "{broken")
  },
  { id: "i6-hooks-left-out", complete: false, request: apply(["claude-team"], true), ran: apply(["claude-team"]) },
  {
    id: "i7-edited-after-run",
    complete: false,
    request: apply(["claude-team"]),
    after: (home) => home.write("claude-team", "skills/smithers/SKILL.md", "replaced later\n")
  },
  { id: "i8-unsupported-client", complete: false, request: apply(["claude-team", "gemini"]) }
]
