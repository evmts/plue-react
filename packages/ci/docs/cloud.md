---
title: "Smithers Cloud"
description: "How to use Smithers Cloud (Alpha): shared cloud cache, deduplicated agent runs, hosted runners, safe PR caching, and automatic failure ordering."
---

**Invite-only private alpha.** Local and self-hosted CI are free. [Request an invite](https://ci.smithers.sh/invite) for a guided trial on an approved repository. We confirm the scope and limits before activation. A request alone does not activate access.

{{cloud-arch}}

## Access and billing

Sponsored trials require no card and end without a charge. Continuing on a paid plan requires an explicit purchase. Local checks remain available after expiry.

Prepaid Cloud credit pays for compute on an enabled account. A top-up does not activate team CI, enable GitHub checks or renew a trial. Check your invitation for the repositories and services included. [Contact us](https://ci.smithers.sh/contact) about a deployment for your team.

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

| Environment                        | Token scope        | Behavior                                              |
| ---------------------------------- | ------------------ | ----------------------------------------------------- |
| Pull requests & local guest agents | Read-only token    | Reads verified passes; never publishes.               |
| Protected default branch (`main`)  | Read + write token | Publishes verified results for future PRs and agents. |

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

This prepares the configuration. Hosted runs require installation, repository approval and capacity on the deployment.

### 5. Managed predictive ordering classifier

Use [Predictive CI](predictive-ci.md) to evaluate ordering on your own history. Keep required checks enabled.

### 6. Model usage

Compute packs do not include model credits. Check your provider’s pricing before enabling model calls.

### 7. Remote MCP for coding agents

Connect any MCP-compatible coding agent directly to your repository:

```text
https://smithers.sh/<owner>/<repo>/mcp
```

See [Connect your coding agent](getting-started/agents.md) for client configs and `$smithers-ci` skill setup.
