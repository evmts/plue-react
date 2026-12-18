---
title: "Smithers Cloud"
description: "How to use Smithers Cloud (Alpha): shared cloud cache, deduplicated agent runs, hosted runners, safe PR caching, and automatic failure ordering."
---

**Alpha.** Free locally and in your own CI. Smithers Cloud adds hosted infrastructure so coding agents, laptops, and GitHub Actions share verified work instead of repeating it.

{{cloud-arch}}

- [Get started on Smithers Cloud](https://smithers.sh/cloud) (Starter & Pro)
- [Work with us](/contact) (Enterprise teams, dedicated infra, or CI engineering)

## Plans

| Feature | Free (`$0`) | Starter (`$20/mo`) | Pro (`$200/mo`) | Enterprise (`Custom`) |
| --- | :---: | :---: | :---: | :---: |
| Skip unchanged tests & TypeScript CI | ✓ | ✓ | ✓ | ✓ |
| Run likely failures first | Bring your own | ✓ | ✓ | ✓ |
| Built-in decision models (PR gates) | Bring your own | Generous | Very generous | Custom |
| Shared cloud cache & parallel dedupe | Self-hosted | ✓ | ✓ | Dedicated |
| Hosted cloud forks & GitHub integration | — | Standard | High limits | Dedicated |
| Forward-deployed CI engineering | — | — | — | ✓ |

## How to use Smithers Cloud features

### 1. Shared remote cache

Declare the remote endpoint in `WORKSPACE.ts` (or pass `--cache` / `SMITHERS_CACHE_URL`) and provide your token via `SMITHERS_CACHE_TOKEN`:

```ts
import { Smithers } from "@smthrs/targets"

const remote = Smithers.RemoteCache.make({
  endpoint: "https://build.smithers.sh"
})
```

```sh
export SMITHERS_CACHE_TOKEN="<your-token>"
smithers-ci check
```

Every check hashes its exact inputs. Hits restore verified outputs from `/ac` and `/cas` instead of rerunning.

### 2. Split read/write cache trust

Prevent untrusted pull requests from poisoning shared cache entries by splitting credentials:

| Environment | Token scope | Behavior |
| --- | --- | --- |
| Pull requests & local guest agents | Read-only token | Reads verified passes; never publishes. |
| Protected default branch (`main`) | Read + write token | Publishes verified results for future PRs and agents. |

The server enforces the split. See [Caching & trust](concepts/cache.md) for full details.

### 3. Cooperative builds (co-builds)

Deduplicate identical in-flight checks across concurrent agents and runners by enabling lease coordination on trusted runs:

```sh
SMITHERS_COBUILD=true smithers-ci check
```

Mark deterministic, offline checks with `SMITHERS_COBUILD_OFFLINE=true`. If two runners start the same uncached check together, one executes it and the other reuses the published result.

### 4. Hosted warm runners & GitHub App

Generate hosted workflow configuration and connect the Smithers GitHub App:

```sh
smithers-ci setup --hosted
```

This creates `.smithers/workflows/ci.ts` and `.smithers/factory.json` to run checks on warm, persistent Smithers machines with native GitHub PR checks.

### 5. Managed predictive ordering classifier

Starter, Pro, and Enterprise automatically train and refresh your repository's failure classifier from CI history so high-risk checks run first.

- Predictions **never** skip required checks.
- **No lock-in:** If you downgrade to Free/self-hosted, the CLI keeps running any existing classifier file already in your local store.

See [Predictive CI](predictive-ci.md) for `--predict`, `--shadow`, and the early pass signal.

### 6. Built-in decision models (PR & workflow gates)

Starter and Pro include a generous monthly decision-model allowance (powered by Cloudflare Clef with zero data retention) so workflows can inspect a diff and test results to return typed yes/no gates, trigger human reviews, or route triage—without needing a separate decision-model subscription.

### 7. Remote MCP for coding agents

Connect any MCP-compatible coding agent directly to your repository:

```text
https://smithers.sh/<owner>/<repo>/mcp
```

See [Connect your coding agent](getting-started/agents.md) for client configs and `$smithers-ci` skill setup.
