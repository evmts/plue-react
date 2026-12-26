# @smthrs/agent-site

The page at `agent.smithers.sh`. It runs the production `@smthrs/agent` loop in
the visitor's tab on a scripted model, or drives the visitor's own agent through
a bridge on their machine. Visitors read
[the guide](../../packages/smithers/agent/docs/guides/connect-your-agent.md).

It is static files: no server code, no key, no account and no database.

## Develop

Use the Node release in [`.node-version`](../../.node-version) and pnpm 11.25.0.
From the repository root:

```bash
pnpm install
pnpm --filter @smthrs/agent-site dev
```

To drive an agent from the development page, start the bridge with the page's
address as `--origin`. The guide has [the commands](../../packages/smithers/agent/docs/guides/connect-your-agent.md#run-the-page-yourself).

## Test

```bash
pnpm --filter @smthrs/agent-site check
pnpm --filter @smthrs/agent-site test
pnpm --filter @smthrs/agent-site test:e2e
```

`test/docs` holds the guide and this file to the code: a limit, a flag, a
failure code, a frame or a link that changes in one place fails there. After you
add, move or remove a page under a package's `docs/`, run `pnpm docs:sync`.

## Build

```bash
pnpm --filter @smthrs/agent-site build
```

The site is `dist/`. To host it yourself, serve it from the root of an origin
of its own, with the headers in `public/_headers`. The bridge lets in only
`https://agent.smithers.sh` unless its owner names another origin with
`--origin`.

## Layout

| Path | What it holds |
| --- | --- |
| `src/contract.ts` | The run events and failure codes both runners speak |
| `src/limits.ts` | The ceilings of one run |
| `src/copy.ts` | Every string the page shows |
| `src/demo/` | The demo: the agent loop in a worker, on a scripted model |
| `src/bridge/` | The page's side of the bridge, and the frames both sides read |
| `src/ui/` | The page |
| `bridge/` | The program a visitor runs beside their agent |
| `capacity/` | The measurements behind the limits |
| `e2e/` | Browser tests |

## Trust

- The site runs nobody's code on a server. The demo runs in the visitor's tab,
  and a connected agent runs on the visitor's machine.
- The page never takes a key. An agent uses the login it already has.
- The bridge takes its command, folder, variables and permissions from the
  command line only. The page can send a pairing code, a message and a stop.
- The bridge listens on `127.0.0.1`, checks the page's origin and takes a
  single-use code. It isn't a sandbox: the agent runs as the visitor.

## Release

[RELEASE.md](RELEASE.md) has staging, release and rollback. The Worker in
`apps/site/docs-redirect` answers `agent.smithers.sh`: unless it is deployed with
`AGENT_SITE_ENABLED=true`, it redirects to the documentation. The old
documentation links work either way. Its README has
[the routes](../site/docs-redirect/README.md#agent-site).
