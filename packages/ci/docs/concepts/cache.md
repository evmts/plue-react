---
title: "When can Smithers reuse a check?"
description: "Learn what a cache hit restores, where Smithers stores results and how to share them between runners."
---

Suppose your job installs dependencies and then runs tests. You edit a test.
If the install inputs still match, Smithers can restore the installed files
and run the tests immediately. Change the lockfile and the install runs again.

## Share local checks between computers

In a GitHub checkout with a Smithers workspace, run `smithers-ci check`
as usual. When both computers have an existing `smthrs mcp login` for
the same Smithers account, the first can publish successful confined
results and declared outputs. The other computer can restore matching
results even after the first computer goes offline. The login needs
repository membership and read access. Publishing also needs write access.
The Git origin and workspace repository must agree. Login discovery needs
POSIX file ownership and permission checks. Windows hosts can use explicit
cache credentials. A declared workspace remote takes precedence over the
login.

The CLI announces the connection and reports remote hits and publications.
Use `smithers-ci check --json` to see `peerCache` with byte counts, local
and remote hits, misses, publications, retries, availability and remote
time. Keep secrets out of build products. Set `SMITHERS_CACHE_DISCOVERY=0`
to disable sharing. Use `--no-cache` to run once without reuse.

An explicit host cache URL and credentials take precedence. The installed
CLI accepts `SMITHERS_CACHE_URL` and `SMITHERS_CACHE_READ_TOKEN` with an
optional `SMITHERS_CACHE_WRITE_TOKEN`. A host that already sets
`SMITHERS_CACHE_TOKEN` can continue using it for both operations. Use
a deployment whose writers you trust. Its operators control who can
read those results.

Local peer entries use separate action keys on disk and over the wire.
Protected stages, agents, remote pools and reproduction runs skip sharing.
Without a connection, checks continue locally. The workflow and replay
cache described below has its own configuration.

## What is cached

Smithers saves results for individual steps. A step can be a command or one
package's share of a [workspace command](splitting.md).

- **Declared inputs.** Smithers restricts the step to the files it declares.
  Reading an undeclared input fails the step. A passing result can go into
  the shared cache.
- **Recorded inputs.** If a step declares no files, Smithers records what it
  reads. It can reuse the result locally while those files stay unchanged.
  The generated workflow uses `actions/cache` to carry these results and the
  compiled Smithers build code between runs.

When a later step needs to run, Smithers restores files the earlier step left
in the checkout and home directory. It never restores a step's own outputs
before running that step. The last step has no downstream files to restore.

The installed dependencies and build outputs saved between steps can take substantial disk space.

**What stays out of the result cache?**

- Failed steps run again. A step skipped by prediction has no result to save.
- Smithers records the names of secrets used by a step. Keep secret values
  out of the files your commands write.
- A tool's own cache starts fresh with each job unless your workflow saves
  and restores it. Files can still pass between steps of the same job.
  See [GitHub Actions caches](github-actions.md#caches).

## When a result is reused

Every step has a key: a hash of its command, its environment, the tools that
run it (the Node.js version, the operating system and the version of Smithers
build) and the content of each file it reads. A run looks each step's key up,
first on its own machine, then in the cache. An equal key means an equal
verdict, so the stored result is taken and the step is reported as `hit`.

Change one file and only the steps that read it get a new key. They run; every
other step is still a hit. The time of day is never part of a key. The commit
is part of it only for a step whose command uses the commit.

Two machines share results when they run the same tools on the same operating
system.

## Where the cache is on a machine

Never in your checkout. A step that checks its tree, with
`git status --porcelain --ignored`, `git clean -ndx`, `find` or `ls`, finds
your repository's files and nothing of Smithers CI's. `apply` adds no line to
your `.gitignore`, because there is nothing to ignore.

| Where it runs                           | The cache directory                                                                                                                  |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| The generated workflow, on a runner     | `smithers-ci` in the runner's temporary directory. `actions/cache` saves it when a job ends and restores it at the next.             |
| `smthrs ci '//...'` on your own machine | A directory named after the repository in your user cache directory: `~/.cache/smithers/`, or `~/Library/Caches/smithers/` on macOS. |
| `smithers-ci` and `smithers-ci replay`  | A temporary directory beside the copies the replay runs in. The replay removes it when it ends.                                      |

On Linux `XDG_CACHE_HOME` moves the user cache directory, as it does for every
program that reads it. Each checkout has a directory of its own, so two clones
of one repository never share a result by accident.

To see the directory a checkout uses and how much it holds:

```bash
smthrs cache status
```

To clear it:

```bash
smthrs cache clear
```

The next run starts cold and fills it again. Deleting the directory does the
same. To keep the cache somewhere else for one run, name the directory:

```bash
smthrs ci '//...' --cache-dir /mnt/fast/smithers-ci
```

## Host the cache

The cache is one small HTTP service and a Postgres database. Both are in the
Smithers repository. You need [Bun](https://bun.sh) 1.4 or later and Postgres.

```sh
git clone https://github.com/smithersai/smithers
cd smithers

createdb smithers_cache
psql -d smithers_cache -f packages/smithers/build/terraform/modules/cache/migrations/0001_initial.sql

export SMITHERS_CACHE_READ_TOKEN="$(openssl rand -hex 32)"
export SMITHERS_CACHE_WRITE_TOKEN="$(openssl rand -hex 32)"
DATABASE_URL=postgres://localhost/smithers_cache PORT=8080 \
  bun packages/smithers/build/terraform/modules/cache/service/server.js
```

It prints `smithers build cache listening on 0.0.0.0:8080`, and
`curl http://127.0.0.1:8080/healthz` prints `{"ok":true}`.

`DATABASE_URL` is the database's connection string. Add a user and a password
to it when your Postgres asks for them.

The cache has two tokens. The read token reuses results. The write token also
stores them. They must differ and be at least 16 characters; the service does
not start with one token or with two equal ones. Any other token is refused
with `401`, and the read token is refused with `403` when it tries to store.
The service also does not start while `SMITHERS_CACHE_TOKEN` is set in its own
environment: that name belongs to the runs that use the cache.

A run on another machine talks to the cache over HTTPS only, so put the
service behind an HTTPS proxy. With [Caddy](https://caddyserver.com), which
gets the certificate itself:

```sh
caddy reverse-proxy --from cache.example.com --to 127.0.0.1:8080
```

Plain HTTP is accepted only for a cache on the same machine, at `localhost`,
`127.0.0.1` or `[::1]`, which is enough to try the cache on one machine.

The same service and database also run in Docker: see the
[self-hosted stack](../../../smithers/build/docs/workspace/remote-caching.md#self-hosted-stack).

## Point CI at the cache

The workflow `smithers-ci apply` writes reads three settings of your GitHub
repository:

| Setting                     | Kind     | Value                     |
| --------------------------- | -------- | ------------------------- |
| `SMITHERS_CACHE_URL`        | Variable | The cache's URL.          |
| `SMITHERS_CACHE_TOKEN`      | Secret   | The write token.          |
| `SMITHERS_CACHE_READ_TOKEN` | Secret   | The read token. Optional. |

With the read token set, a pull request reuses results and stores none.
Without it, a pull request is given no token. The write token is given only to
a run that is not a pull request.

```sh
gh variable set SMITHERS_CACHE_URL --body https://cache.example.com
gh secret set SMITHERS_CACHE_TOKEN
gh secret set SMITHERS_CACHE_READ_TOKEN
```

`--cache` writes a URL into the workflow, which is used until the variable is
set:

```sh
bunx smithers-ci@1.0.0-rc.23 apply --cache https://cache.example.com
```

The URL is `https://`, with no user name, password, query or fragment. The
workflow is a file you commit, so `apply` refuses a URL with a user name or a
password with exit 2. A token is never printed or written to a file.

A cache is never required. A cache that is down, or that refuses the token,
never fails a run:

| The run has                  | What it does                                                                  |
| ---------------------------- | ----------------------------------------------------------------------------- |
| No URL                       | Runs every step and prints `No shared cache, so results stay on this runner.` |
| A URL and no token           | Runs every step and prints `remote cache off: no credentials`.                |
| A token the cache refuses    | Prints a warning that names `HTTP 401`, then runs every step.                 |
| A cache that does not answer | Prints a warning, then runs every step.                                       |

GitHub gives a pull request from a fork no secrets, so it runs without the
cache.

### Who can read a token

A token is a secret of the job, and the steps of the job are your repository's
code. What keeps a step from the token depends on the runner:

- **Linux.** A step cannot read the token from another process. `smthrs` runs
  the steps where they see no process but their own and where `sudo` gains no
  privilege. The workflow installs bubblewrap for this.
- **Linux with a container daemon the step can reach**, as on a GitHub
  runner. A step that talks to the daemon can have it read any process of the
  machine, the token with it.
- **macOS and Windows.** A step can read the token from the program that runs
  it.
- **Linux without bubblewrap, or as `root`.** A step can read the token.

So give each run the least it needs:

- The read token reuses results and stores none. A step that reads it can
  fetch what your CI has stored.
- The write token also stores results. A step that reads it can store a
  result that later runs reuse, a wrong one included.
- Set `SMITHERS_CACHE_READ_TOKEN`. A pull request then reuses what your CI
  has stored. A pull request never holds the write token, on any runner,
  whether the read token is set or not.
- A pull request from a fork is given no token.

A token opens the cache and nothing else. It is not a GitHub token and reaches
no other service.

A URL that can never work is a mistake to fix, not a cache that is down: a
run given a URL that is not HTTPS, or one with a query, stops before its first
step and says why.

`smithers-ci` and `smithers-ci replay` take the same URL, with the token in
the `SMITHERS_CACHE_TOKEN` environment variable:

```sh
bunx smithers-ci@1.0.0-rc.23 --cache https://cache.example.com
bunx smithers-ci@1.0.0-rc.23 replay --cache https://cache.example.com
```

## Across machines

The workflow `smithers-ci apply` writes has one job per machine your CI names
in `runs-on`. Each job checks out the repository and runs the targets for that
machine's operating system. When your CI asks for several versions of a tool,
each machine gets one job per set of versions, and each of those jobs runs the
targets of its set.

Each job keeps its own results between runs with `actions/cache`. Jobs share
results only through the cache: with `SMITHERS_CACHE_URL` set, a job reuses what
another job stored.

`smithers-ci` and `smithers-ci replay` run every target on the machine you run
them on.

## See also

- [How it works](how-it-works.md)
- [Remote caching in Smithers build](../../../smithers/build/docs/workspace/remote-caching.md)
