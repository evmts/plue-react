# @smthrs/harness-detect

Which coding-agent CLIs this machine has, and which account each one is
signed into.

Given a host, the package answers one question for every harness id in the
`HARNESS_IDS` contract (`claude`, `codex`, `gemini`, `kimi`, `opencode`,
`opencode-kimi`, `opencode-cerebras`, `crush`, `amp`, `cursor-agent`,
`hermes`, `pi`): is the binary installed, what version is it, is it signed
in, and how does it take a model on its command line. The answer is a
`Harness` row from `@smthrs/rpc/LocalApp` — the same shape the app's
`GET /api/harnesses` returns.

The package spawns nothing, reads no file, and knows no runtime. Every host
fact arrives through an injected `HarnessHost`, which is what makes the whole
table assertable over fixtures instead of over whatever happens to be
installed on the developer's laptop.
Path formatting and `PATH` separators follow `host.platform`. Config directory
overrides must be absolute; relative and blank values use the default directory.
Windows overrides must include a drive or a complete UNC share, so detection
never resolves a credential path against the current directory.

## What it detects

- **The binary.** Explicit candidate dirs are searched before `PATH`, in
  order: `~/.local/bin`, `~/.bun/bin`, `/opt/homebrew/bin`, `/usr/local/bin`,
  the nvm node dirs newest first, `~/.cargo/bin`, `~/.opencode/bin`. A Finder
  launch inherits the launchd `PATH`, which holds none of these, so the
  candidate dirs are not an optimization. On Windows the two POSIX prefixes are
  skipped and a binary matches only with a `PATHEXT` extension (default
  `.COM;.EXE;.BAT;.CMD`), so `claude.cmd` is found and the POSIX shim beside it
  is not. A relative `PATH` entry (`.`, `node_modules/.bin`) is skipped, so a
  cloned repository in the cwd cannot plant a binary for detection to probe.
  An empty or relative `home` contributes no candidate dirs or nvm listing;
  Windows homes must include a drive or a complete UNC share.
- **The version.** `<binary> --version`, delegated to the host, parsed with
  `parseVersionLine` — `"2.1.247 (Claude Code)"` is `2.1.247` and
  `"crush version v0.1.11"` is `0.1.11`. The result has escape sequences and
  control characters stripped and is at most `VERSION_MAX_LENGTH` (64)
  characters, so a hostile binary cannot drive the terminal that renders it.
  A probe that throws or rejects leaves that version `null`; other rows remain available.
- **The account.** Per vendor, off this user's own files: `.claude.json`'s (only in an absolute `CLAUDE_CONFIG_DIR` when set, otherwise `~`)
  `oauthAccount` then `.credentials.json`, the Codex `auth.json` `id_token`'s
  `email` claim (decoded, never verified, never returned), the OpenCode
  `auth.json` providers, and so on, with the vendor's API-key environment
  variable as the last signal. OpenCode's three rows and Crush's `providers.json`
  honor `XDG_DATA_HOME`; Crush's `crush.json` and Amp's `secrets.json` honor
  `XDG_CONFIG_HOME`. OpenCode also recognizes `CEREBRAS_API_KEY` and
  `OPENROUTER_API_KEY`, using the same credential keys as its model listing. The status is one of `signed-in`, `api-key`,
  `binary-only`, `unavailable`. When `home` is not absolute, no credential
  files are consulted; binaries from absolute search dirs and API-key
  environment variables still work. Emails, organization labels, provider names
  and config-path labels have escape sequences, controls and bidi overrides stripped,
  are trimmed, and are capped at `ACCOUNT_MAX_LENGTH` (256) characters per field.
  Fields that become empty are omitted. A throwing credential read leaves that
  row `binary-only`, without an account, and does not hide other harnesses.
- **The model flag.** `harnessModelSpec(id)` gives the binary and the flag
  that precedes a model id, and `harnessModels(id)` adds the verified
  suggestions and the argv that lists models. Every entry is read off the
  installed binary's own `--help`; a harness whose help names no model flag
  has no entry and never runs as a custom agent.

## The host interface

```ts
interface HarnessHost {
  readonly env: Readonly<Record<string, string | undefined>>
  readonly home: string
  readonly platform: string
  /** Entries of a directory, or [] when it does not exist. */
  readonly listDir: (dir: string) => ReadonlyArray<string>
  /** True for an existing regular file (a symlink to one counts). */
  readonly isFile: (path: string) => boolean
  /** File text, or null when it cannot be read. */
  readonly readText: (path: string) => string | null
  /** `<binary> --version`, or null when it fails or exceeds the host's timeout. */
  readonly version: (binary: string) => Promise<string | null>
  /** Facts the adapter already holds; read only by `selectHarnessWith`. */
  readonly evidence?: HarnessEvidenceTable
}
```

Four reads and one probe. Nothing in the table reaches past them, so a test
host is a record of fixtures and a production host is thirty lines of
`node:fs`.

## Selecting a harness

Selection runs only when onboarding or a workflow asks for it. A request
without a `trigger` returns `not-requested` and reads nothing.

```ts
import { selectHarnessWith, SUBSCRIPTION_HARNESS_IDS } from "@smthrs/harness-detect"

const selection = await selectHarnessWith(host, {
  trigger: "workflow", // or "onboarding"
  candidates: SUBSCRIPTION_HARNESS_IDS, // the workflow's own order
  personal: true, // this is the account owner's machine
  allowMetered: false // pay-per-use credentials need this set to true
})
```

`selectHarness(request, harnesses, evidence?)` is the same choice over rows
you already hold. This function is pure. The host version probes only requested
candidates through the injected host. Neither function contacts a provider.
Treat an unverified result as a suggestion. Check access before launching.
Report a missing required adapter as `supported: false` and exhausted credits
as `quota: "exhausted"`. Both block selection.

- **Order.** A ready subscription, an unverified subscription, a ready metered
  credential, an unverified metered credential; ties keep the candidate order.
  Only a Claude Code or Codex sign-in is a subscription. It wins even when an
  API key is also set, and `withholdEnv` names the key variables the launcher
  drops so the subscription is what runs.
- **Bound.** With `bound` set, only that harness is assessed. It is never
  replaced.
- **Spending.** A metered credential is `metered-not-authorized` unless the
  request sets `allowMetered`. A subscription is `subscription-personal-only`
  unless the request sets `personal`.
- **Evidence.** A row is a local signal. The adapter states what it has
  observed in `host.evidence`: `supported`, `account` (`active`, `expired`,
  `signed-out`), `billing` (`subscription`, `metered`), `scope` (`granted`,
  `missing`), `reachable`, and `quota` (`available`, `exhausted`,
  `rate-limited`). Anything absent is reported as unknown and the selection is
  `verified: false`.
- **Answer.** `selected` or `needs-input`, with one readiness entry per
  candidate: `blockers` (`unsupported`, `not-installed`, `signed-out`,
  `expired`, `scope-missing`, `unreachable`, `quota-exhausted`, `rate-limited`,
  `subscription-personal-only`, `metered-not-authorized`) and `unknowns`
  (`signal-only`, `billing-unknown`, `scope-unknown`, `reachability-unknown`,
  `quota-unknown`). It holds harness ids, codes and variable names only.
  Nothing is retried; the caller decides what to do with a blocker.

## Example

```ts
import { detectHarnessesWith, parseVersionLine, probeEnv, VERSION_TIMEOUT_MS } from "@smthrs/harness-detect"
import type { HarnessHost } from "@smthrs/harness-detect"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { homedir } from "node:os"

const host: HarnessHost = {
  env: process.env,
  home: process.env.HOME || homedir(),
  platform: process.platform,
  listDir: (dir) => {
    try {
      return readdirSync(dir)
    } catch {
      return []
    }
  },
  isFile: (path) => {
    try {
      return statSync(path).isFile()
    } catch {
      return false
    }
  },
  readText: (path) => {
    try {
      return readFileSync(path, "utf8")
    } catch {
      return null
    }
  },
  version: async (binary) => {
    try {
      const child = Bun.spawn([binary, "--version"], {
        stdout: "pipe",
        stderr: "ignore",
        stdin: "ignore",
        timeout: VERSION_TIMEOUT_MS,
        killSignal: "SIGKILL",
        // The probe sees the allowlist and nothing else, so a session token
        // never reaches a CLI that is only reporting its version.
        env: probeEnv(process.env)
      })
      const [code, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()])
      return code === 0 ? parseVersionLine(stdout) : null
    } catch {
      return null
    }
  }
}

for (const harness of await detectHarnessesWith(host)) {
  console.log(harness.id, harness.status, harness.version ?? "-")
}
```

## Probe safety

`PROBE_ENV_KEYS` is the complete set of environment variables a `--version`
probe child may see, and `probeEnv` builds that environment plus `NO_COLOR`.
Anything else — `SMITHERS_CLOUD_TOKEN`, `GITHUB_TOKEN`, every provider API
key — is dropped, because a process that only prints its version has no
business holding a credential. `probeEnv` also drops relative `PATH` entries,
so a probed script's `#!/usr/bin/env node` cannot resolve an interpreter out
of the cwd. `probeEnv(source, platform?)` defaults to the native platform;
an explicit platform selects its path separators and absolute-path rules.
On Windows, a copied `Path` (or any casing) is forwarded as `PATH`.

A model-list probe uses `modelProbeEnv(id, source)` instead: `probeEnv` plus
only the `listCredentials` of that harness's model table (`opencode models
kimi-for-coding` gets `KIMI_API_KEY` and nothing else). A harness with no
model listing gets no key. Sandboxing the probe is the adapter's job; the
allowlist is shared so every adapter drops the same things.

## Exports

| Export                                           | What it is                                                          |
| ------------------------------------------------ | ------------------------------------------------------------------- |
| `detectHarnessesWith(host)`                      | The whole table: one `Harness` row per contract id, in order        |
| `selectHarnessWith(host, request)`               | Detect, then select, only for a triggered request                   |
| `selectHarness(request, harnesses, evidence?)`   | The choice over rows and adapter evidence                           |
| `SUBSCRIPTION_HARNESS_IDS`                       | The harnesses whose sign-in is a personal subscription              |
| `HarnessEvidence`, `HarnessEvidenceTable`        | What an adapter has observed about a harness                        |
| `HarnessSelectionRequest`, `HarnessSelection`    | The selection request and answer                                    |
| `HarnessReadiness`                               | One candidate's credential, state, blockers and unknowns            |
| `HarnessHost`                                    | The injected host interface                                         |
| `HarnessId`                                      | One of `HARNESS_IDS`                                                |
| `DETECTORS`                                      | The table itself: binary, launch argv, model table, sign-in signal  |
| `Detector`, `Signal`, `HarnessModels`            | The table's types                                                   |
| `harnessCandidateDirs(host)`                     | The dirs searched before `PATH`, in order                           |
| `findBinary(name, host)`                         | The first candidate dir, then `PATH` entry, holding a binary        |
| `harnessModels(id)` / `harnessModelSpec(id)`     | The model flag, suggestions and list argv                           |
| `decodeJwtClaims(token)`                         | A JWT payload, unverified, never throwing                           |
| `parseVersionLine(output)`                       | The version out of a CLI banner                                     |
| `probeEnv(source, platform?)` / `PROBE_ENV_KEYS` | The environment a `--version` probe child gets                      |
| `modelProbeEnv(id, source)`                      | The environment a model-list probe child gets                       |
| `VERSION_TIMEOUT_MS`                             | The budget one `--version` gets                                     |
| `ACCOUNT_MAX_LENGTH`                             | The longest email or label a harness account carries                |
| `sanitizeDisplayText(value)`                     | Control-free, trimmed text before a display field applies its bound |
| `VERSION_MAX_LENGTH`                             | The longest version string `parseVersionLine` returns               |

Account field lengths are also enforced by `HarnessSchema` at the RPC boundary.
`sanitizeDisplayText` is shared by account readers and `parseVersionLine`; callers
of the sanitizer apply the bound appropriate to their field.
