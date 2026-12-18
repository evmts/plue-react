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

Smithers looks for an eligible result on this runner first. With a shared
cache configured, it can also look there. Reuse depends on the command,
toolchain, operating system and inputs, including relevant environment
variables and the files a step reads.

For example, a type check that reads a package’s declarations can reuse its
result after an implementation change if the declarations stay identical.
A check that reads the changed implementation needs a new result. Either
check can still run when no matching entry is available, an entry was evicted,
or Smithers cannot verify the inputs.

## Cache FAQ

### When should I run one step fresh?

During setup, you or your agent should identify non-hermetic checks.
If a result can change without a tracked input changing, split the work.
Keep the reproducible part cached. Run only the part that depends on the
clock, a live service or randomness fresh.

For a native `PACKAGE.ts` target, use `S.Shell.Build` with `cache: false`.
For a single run without reuse, use `smithers-ci check --no-cache`.

### How do I test a deadline?

A certificate’s expiration date stays the same while its
remaining lifetime shrinks. On Linux, extract the date in one step and
compare it with the clock in the next. Set `SMITHERS_CI_CACHE: "false"` on
the second step in the original workflow, then run `smithers-ci apply`.

```yaml
- name: Read certificate expiration
  run: openssl x509 -in cert.pem -noout -enddate > expiry.txt

- name: Require more than seven days remaining
  env:
    SMITHERS_CI_CACHE: "false"
  run: |
    expires=$(cut -d= -f2 expiry.txt)
    deadline=$(date -u -d "$expires" +%s)
    now=$(date -u +%s)
    test "$deadline" -gt "$((now + 604800))"
```

### Can a cached health check tell me whether a service is up?

No. A service that returned HTTP 200 yesterday can return 503 today even
if the commit is identical. Cache the build and run the request in its own
step with `SMITHERS_CI_CACHE: "false"` in that step's `env`. A cache hit
would skip the request entirely. Smithers does not record and replay HTTP
responses. Declaring a step’s files does not make its network responses
reproducible.

### What about randomized tests?

A reproducible test can use a fixed seed declared as an input. To try a new
seed on every run, keep the build cached and run the randomized test fresh.

### Does changing a file’s modification time invalidate the cache?

For regular file metadata, Smithers follows Git. Changing whether a file is
executable counts. Smithers can reuse a result after changes to just the
last-modified time, owner, other permission bits or hard-link count.

For example, a Next.js blog might sort Markdown posts by last-modified time.
If the build reads those times directly, disable reuse for that step.

```yaml
- name: Build blog
  run: npm run build
  env:
    SMITHERS_CI_CACHE: "false"
```

Other steps can still reuse results. The command sees the file times in its
checkout, which may differ from the times on your computer. For stable
ordering across checkouts, put a publication date in each post.

### Do I need to declare environment variables?

Declare any environment dependency the TypeScript analysis cannot see.
For example, a program may build a variable name from a user setting. An
undeclared dynamic read can let a passing result hide a failure. Use
`SMITHERS_CI_ENV_INPUTS` on the imported step or `inheritEnv` on a native
target. See [runner variables](how-it-works.md#a-runners-variables).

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
psql -v ON_ERROR_STOP=1 -d smithers_cache -f packages/smithers/build/terraform/modules/cache/migrations/0001_initial.sql
psql -v ON_ERROR_STOP=1 -d smithers_cache -f packages/smithers/build/terraform/modules/cache/migrations/0002_cobuild_leases.sql

export SMITHERS_CACHE_READ_TOKEN="$(openssl rand -hex 32)"
export SMITHERS_CACHE_WRITE_TOKEN="$(openssl rand -hex 32)"
DATABASE_URL=postgres://localhost/smithers_cache PORT=8080 \
  bun packages/smithers/build/terraform/modules/cache/service/server.js
```

Already on schema v1? Stop the service, back up the database, run only the
second `psql` command (`0002_cobuild_leases.sql`) and restart with your existing
tokens. The migration preserves cached entries. Check the version with
`psql -d smithers_cache -c 'SELECT schema_version FROM smithers_build_cache_schema'`.
The service requires version 2.

On startup the service prints `smithers build cache listening on 0.0.0.0:8080`, and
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
[self-hosted stack](https://github.com/smithersai/smithers/blob/main/packages/smithers/build/docs/workspace/remote-caching.md#self-hosted-stack).

## Point CI at the cache

The new workflow checks pull requests and pushes with read-only access.
Set the repository variable and secret below. Leave the secret unset for
repositories where contributors should have no access to cached results.

```sh
gh variable set SMITHERS_CACHE_URL --body https://cache.example.com
gh secret set SMITHERS_CACHE_READ_TOKEN
```

To populate the cache, review the generated `cache-publish` job first.
It reruns eligible, independent Linux checks after verification succeeds
on a push to the default branch. If no check qualifies, there is no job.

1. Create a GitHub environment named `cache-publish`. Restrict deployments
   to the protected default branch and require approval where appropriate.
2. Store the writer **only in that environment**. Remove any old repository
   write secret and rotate the token before switching workflows.
3. Set the repository variable `SMITHERS_CACHE_PUBLISH` to the full repository
   name, for example `acme/widgets`, to enable the job.

```sh
gh secret set SMITHERS_CACHE_WRITE_TOKEN --env cache-publish
gh variable set SMITHERS_CACHE_PUBLISH --body acme/widgets
```

These instructions apply to workflows with a separate `cache-publish` job.
Check the generated file before enabling writes. Older workflows that read
`secrets.SMITHERS_CACHE_TOKEN` need to be regenerated with the new CLI.

With a build that generates the separate publisher, use `--cache` to set a
fallback URL. The repository variable takes precedence when set.

```sh
smithers-ci apply --cache https://cache.example.com
```

The URL is `https://`, with no user name, password, query or fragment. The
workflow is a file you commit, so `apply` refuses a URL with a user name or a
password with exit 2. A token is never printed or written to a file.

If the shared cache is unavailable, Smithers can still use eligible results
on the runner, including results restored by `actions/cache`. Checks with
no usable result run locally.

| Configuration                   | What to look for                                                       |
| ------------------------------- | ---------------------------------------------------------------------- |
| No URL                          | The workflow prints `No shared cache, so results stay on this runner.` |
| A URL and no token              | The CLI prints `remote cache off: no credentials`.                     |
| A token the service refuses     | A warning names `HTTP 401`.                                            |
| A service that does not respond | A warning explains why remote caching stopped.                         |

GitHub withholds repository secrets from pull requests from forks by
default. Those runs can still reuse local results.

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

A remote HTTP URL or a URL with a query stops the run before its first
step. Use HTTPS except on the loopback addresses listed above.

`smithers-ci` and `smithers-ci replay` take the same URL, with the token in
the `SMITHERS_CACHE_TOKEN` environment variable:

```sh
bunx smithers-ci@1.0.0-rc.26 --cache https://cache.example.com
bunx smithers-ci@1.0.0-rc.26 replay --cache https://cache.example.com
```

## Across machines

Review the generated matrix to see which operating systems and tool versions
run each check. The verification job can restore results from an Actions
archive. A shared cache also lets compatible jobs read results published by
a trusted runner. A URL alone does not grant access.

Local replay runs on your machine. Read the report for jobs it could not
reproduce on that platform.

## See also

- [How it works](how-it-works.md)
- [Remote caching in Smithers build](https://github.com/smithersai/smithers/blob/main/packages/smithers/build/docs/workspace/remote-caching.md)
