import assert from "node:assert/strict"
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { affected, cursor, drain, enqueue, exclusive, type Job, order, stacks } from "../rollout/delivery.ts"
import { deploy, type Lease, type Production, reconcile } from "../rollout/production.ts"
import {
  approved,
  branch,
  draft,
  manifest,
  nextCandidate,
  prepareCandidate,
  propose,
  review
} from "../rollout/proposal.ts"
import { assertHistory, fetchMain, git, github, publication, publish, repo } from "../rollout/source.ts"

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "main-delivery-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const sha = "a".repeat(40)
const job: Job = { target: "mvp", sha, version: "" }
const release: Job = { ...job, target: "npm", version: "1.0.0-rc.29" }
const host = (probe: Lease["probe"]): Production => ({
  fablePassed: async () => false,
  withLease: async (_, work) =>
    work({
      probe,
      environment: async () => ({ ALCHEMY_STAGE: "test", DOCS_REDIRECT_ZONE: "example.org" }),
      worker: async () => {
        throw new Error("No qualified artifact")
      }
    })
})

test("main delivery selects docs, Flows, CI and all eleven production stacks", () => {
  assert.deepEqual(affected(["apps/site/docs/app/pages/guide.md"]), ["mvp", "factory"])
  assert.deepEqual(affected(["apps/patterns-site/build.mjs"]), ["flows"])
  assert.deepEqual(affected(["apps/mvp/worker/ci/Dispatch.vibe"]), ["mvp"])
  assert.deepEqual(affected(["apps/ci-site/ops/worker.ts"]), ["ci", "observer"])
  assert.deepEqual(affected(["pnpm-lock.yaml"]), order)
  assert.deepEqual(affected([".github/pull_request_template.md"]), [])
  assert.equal(order.length, 11)
  for (const name of order) assert.ok(affected([stacks[name] + "/alchemy.run.ts"]).includes(name))
})

test("ordinary merges and version bumps cannot deploy, forks and rewound main are refused", (t) => {
  const dir = fixture(t)
  git(dir, "init", "-b", "main")
  git(dir, "config", "user.name", "Delivery test")
  git(dir, "config", "user.email", "test@example.org")
  git(dir, "remote", "add", "origin", "https://github.com/fork/smithers")
  assert.throws(() => fetchMain(dir), /canonical/)
  mkdirSync(join(dir, "packages/ci"), { recursive: true })
  const commit = (version: string, description: string) => {
    writeFileSync(join(dir, "packages/ci/package.json"), JSON.stringify({ version, description }))
    git(dir, "add", ".")
    git(dir, "-c", "commit.gpgsign=false", "commit", "-m", description)
    return git(dir, "rev-parse", "HEAD")
  }
  const base = commit("1.0.0-rc.28", "baseline")
  const ordinary = commit("1.0.0-rc.28", "ordinary merge")
  const first = commit("1.0.0-rc.29", "rc")
  const second = commit("1.0.0", "stable")
  for (const tip of [base, ordinary, first, second]) {
    assert.equal(approved(dir, base, tip, () => assert.fail("No deployment PR")), undefined)
  }
  assert.throws(() => assertHistory(dir, second, base), /diverged/)
  assert.throws(() => assertHistory(dir, "HEAD", second))
})

test("only RC versions can be planned and published, unused RC.29 is preserved", async () => {
  const tags = "abc\trefs/tags/v1.0.0-rc.28"
  assert.equal(nextCandidate(release.version, tags), release.version)
  assert.equal(nextCandidate(release.version, tags + "\ndef\trefs/tags/v1.0.0-rc.29"), "1.0.0-rc.30")
  for (const version of ["1.0.0", "1.0.1", "1.0.0-beta.1", "1.0.0-rc.01"]) {
    assert.throws(() => nextCandidate(version, tags))
    await assert.rejects(
      publish({ ...release, version }, {
        lookup: () => assert.fail(),
        cut: async () => assert.fail(),
        published: () => assert.fail()
      }),
      /Only release candidates/
    )
  }
})

test("deployment PR creation, refresh and squash merge gate one exact Git tree", async (t) => {
  const dir = fixture(t)
  const origin = join(dir, "remote")
  const root = join(dir, "controller")
  git(dir, "init", "--bare", origin)
  git(dir, "init", "-b", "main", root)
  git(root, "remote", "add", "origin", origin)
  const env = {
    GIT_AUTHOR_NAME: "Delivery test",
    GIT_AUTHOR_EMAIL: "test@example.org",
    GIT_COMMITTER_NAME: "Delivery test",
    GIT_COMMITTER_EMAIL: "test@example.org"
  }
  for (const [key, value] of Object.entries(env)) setIdentity(key, value)
  function setIdentity(key: string, value: string) {
    const prior = process.env[key]
    process.env[key] = value
    t.after(() => {
      if (prior === undefined) delete process.env[key]
      else process.env[key] = prior
    })
  }
  const commit = (message: string) => {
    git(root, "add", ".")
    git(root, "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", message)
    return git(root, "rev-parse", "HEAD")
  }
  const base = commit("baseline")
  mkdirSync(join(root, "apps/patterns-site"), { recursive: true })
  const file = join(root, "apps/patterns-site/worker.ts")
  writeFileSync(file, "one")
  const first = commit("ordinary change")
  const ref = "refs/heads/" + branch(base)
  const head = () => git(root, "ls-remote", "origin", ref).split("\t")[0]!
  const requests: string[] = []
  let open: { number: number; body: string; state: string } | undefined
  function request(path: string, ...flags: string[]) {
    if (path.startsWith("pulls?")) return open ? [open] : []
    requests.push(path)
    open = { number: 42, body: flags.find((v) => v.startsWith("body="))!, state: "open" }
    return open
  }
  await review(root, dir, propose(root, base, first)!, request)
  await review(root, dir, propose(root, base, first)!, request)
  assert.deepEqual(requests, ["pulls"])
  const old = head()
  writeFileSync(file, "two")
  const source = commit("new change before review")
  const plan = propose(root, base, source)!
  assert.deepEqual(plan, { base, source, targets: ["flows"], npm: null })
  await review(root, dir, plan, request)
  assert.deepEqual(requests, ["pulls", "pulls/42"])
  const reviewed = head()
  git(root, "fetch", "origin", ref)
  git(root, "merge-base", "--is-ancestor", old, reviewed)
  git(root, "checkout", reviewed, "--", manifest)
  const sha = commit("release: deploy flows")
  const pr = {
    merged_at: "2026-12-19",
    merge_commit_sha: sha,
    head: { ref: branch(base), sha: reviewed, repo: { full_name: repo } },
    base: { ref: "main", repo: { full_name: repo } }
  }
  assert.equal(approved(root, base, sha, () => []), undefined)
  assert.equal(approved(root, base, sha, () => [{ ...pr, merged_at: null }]), undefined)
  assert.equal(approved(root, base, sha, () => [{ ...pr, head: { ...pr.head, sha: old } }]), undefined)
  assert.equal(approved(root, base, sha, () => [{ ...pr, head: { ...pr.head, repo: null } }]), undefined)
  assert.deepEqual(approved(root, base, sha, () => [pr]), { sha, jobs: [{ sha, target: "flows", version: "" }] })
  assert.equal(propose(root, sha, sha), undefined)
  // Versioning is authorized by the reviewed deployment commit, not the source PR.
  mkdirSync(join(root, "packages/ci"), { recursive: true })
  writeFileSync(join(root, "packages/ci/package.json"), JSON.stringify({ version: release.version }))
  const packageSource = commit("change packages")
  const cut = propose(root, sha, packageSource)!
  assert.equal(cut.npm, release.version)
  writeFileSync(join(root, manifest), JSON.stringify(cut))
  const packageHead = commit("release: deploy packages")
  git(root, "push", "origin", packageHead + ":refs/heads/" + branch(sha))
  const packagePR = { ...pr, merge_commit_sha: packageHead, head: { ...pr.head, ref: branch(sha), sha: packageHead } }
  assert.deepEqual(approved(root, sha, packageHead, () => [packagePR])?.jobs.at(-1), { ...release, sha: packageHead })
  assert.equal(approved(root, packageHead, packageHead, () => [packagePR]), undefined)
})

test("Smithers SQLite restart reconciles a lost acknowledgement without republishing", async (t) => {
  const root = fixture(t)
  const writes: string[] = []
  let lost = true
  const apply = (item: Job) =>
    reconcile(item, host(async () => writes.includes(item.target) ? "verified" : "safe"), async () => {
      writes.push(item.target)
      if (item.target === "flows" && lost) {
        lost = false
        throw new Error("Lost acknowledgement")
      }
    })
  await exclusive(root, async (db) => {
    enqueue(db, sha, [job, { ...job, target: "flows" }, { ...job, target: "redirects" }])
    await assert.rejects(exclusive(root, async () => {}), /locked/)
    const results = await drain(root, db, apply)
    assert.deepEqual(results.map((r) => r.status), ["verified", "failed"])
    assert.deepEqual(writes, ["mvp", "flows"])
  })
  await exclusive(root, async (db) => {
    assert.equal(cursor(db), sha)
    const results = await drain(root, db, apply)
    assert.deepEqual(results.map((r) => r.status), ["verified", "verified"])
    assert.deepEqual(writes, ["mvp", "flows", "redirects"])
    assert.deepEqual(await drain(root, db, apply), [])
  })
})

test("a crash after claiming a job, an unknown provider result and a pending release remain durable", async (t) => {
  const root = fixture(t)
  await exclusive(root, async (db) => {
    enqueue(db, sha, [job, release])
    db.exec("UPDATE jobs SET attempts=1,status='running' WHERE target='mvp'")
  })
  await exclusive(root, async (db) => {
    const second = "b".repeat(40)
    enqueue(db, second, [{ ...release, sha: second, version: "1.2.0" }])
    let writes = 0
    const results = await drain(root, db, async (item) =>
      item.target === "npm" ?
        "pending" :
        reconcile(item, host(async () => "unknown"), async () => {
          writes++
        }))
    assert.equal(writes, 0)
    assert.deepEqual(results.map((r) => r.status), ["failed", "pending"])
    assert.deepEqual((await drain(root, db, async () => "verified")).map((r) => r.sha), [sha, sha, second])
  })
})

test("release retries observe an annotated tag, never move or recreate it", async (t) => {
  const dir = fixture(t)
  const repo = join(dir, "origin")
  git(dir, "init", "--bare", repo)
  git(dir, "init", "-b", "main")
  git(dir, "remote", "add", "origin", repo)
  git(dir, "config", "user.name", "Delivery test")
  git(dir, "config", "user.email", "test@example.org")
  git(dir, "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "release")
  const head = git(dir, "rev-parse", "HEAD")
  let cuts = 0
  const publisher = github(dir, head, async (tag) => {
    cuts++
    git(dir, "-c", "tag.gpgsign=false", "tag", "-a", tag, "-m", "test", head)
    git(dir, "push", "origin", "refs/tags/" + tag)
  })
  const attempt = () => publish({ ...release, sha: head }, { ...publisher, published: () => "pending" })
  assert.equal(await attempt(), "pending")
  assert.equal(await attempt(), "pending")
  await assert.rejects(publish(release, publisher), /does not identify/)
  assert.equal(cuts, 1)
})

test("Release requires a successful run and publish receipt for that exact SHA and tag", () => {
  const run = { id: 17, head_branch: "v1.0.0-rc.29", head_sha: sha, event: "push", conclusion: "success" }
  const check = (changes: object, receipt: boolean) =>
    publication(sha, "v1.0.0-rc.29", (path) =>
      path.endsWith("/artifacts")
        ? { artifacts: receipt ? [{ name: "release-publish-receipt-17" }] : [] }
        : { workflow_runs: [{ ...run, ...changes }] })
  assert.equal(check({}, true), "verified")
  assert.equal(check({ head_sha: "wrong" }, true), "pending")
  assert.equal(check({ head_branch: "main" }, true), "pending")
  assert.equal(check({ conclusion: null }, false), "pending")
  assert.throws(() => check({ event: "workflow_dispatch" }, false), /receipt/)
  assert.throws(() => check({ conclusion: "failure" }, true), /receipt/)
})

test("production recipes plan before publish, preserve mvp rollback and refuse an unqualified Worker", async (t) => {
  const dir = fixture(t)
  const calls: string[] = []
  await host(async () => "safe").withLease(job, async (lease) => {
    for (const target of order) {
      const run = () =>
        deploy(dir, { ...job, target }, lease, async (_, args) => {
          calls.push(args.join(" "))
          return "worker bundle"
        })
      if (target === "bugs") await assert.rejects(run(), /qualified/)
      else await run()
    }
    return "verified"
  })
  assert.ok(calls.includes("pnpm exec smthrs flow start rollout --wait"))
  assert.ok(calls.includes("node scripts/probe.mjs"))
  assert.equal(calls.filter((c) => c.endsWith("--dry-run")).length, 6)
  assert.equal(calls.filter((c) => c.endsWith("test --yes")).length, 6)
})

test("a newer fix replaces a failed desired deployment and runs before the waiting redirect", async (t) => {
  const root = fixture(t)
  await exclusive(root, async (db) => {
    enqueue(db, sha, [job, { ...job, target: "redirects" }])
    await drain(root, db, async () => {
      throw new Error("bad build")
    })
    const second = "b".repeat(40)
    enqueue(db, second, [{ ...job, sha: second }])
    const results = await drain(root, db, async () => "verified")
    assert.deepEqual(results.map(({ target, sha }) => [target, sha]), [["mvp", second], ["redirects", sha]])
  })
})

test("draft review opens one GitHub PR without a host, delivery cursor change or tag", async (t) => {
  const state = fixture(t)
  const root = join(state, "source")
  const remote = join(state, "remote")
  git(state, "init", "--bare", remote)
  git(state, "init", "-b", "main", root)
  git(root, "config", "user.name", "Smithers publisher")
  git(root, "config", "user.email", "publisher@example.org")
  git(root, "remote", "add", "origin", remote)
  function commit(name: string) {
    git(root, "add", ".")
    git(root, "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", name)
    git(root, "push", "origin", "HEAD:refs/heads/main")
    return git(root, "rev-parse", "HEAD")
  }
  // Use the actual source allowlist so draft creation exercises the same Git staging rules as main.
  copyFileSync(new URL("../../../.gitignore", import.meta.url), join(root, ".gitignore"))
  const base = commit("baseline")
  mkdirSync(join(root, "apps/mvp"), { recursive: true })
  const app = join(root, "apps/mvp/README.md")
  writeFileSync(app, "docs")
  const source = commit("docs")
  let pr: { number: number; state: string; draft: boolean; body: string } | undefined
  let writes = 0
  const request = (path: string, ...args: string[]) => {
    if (path.startsWith("pulls?")) return pr ? [pr] : []
    assert.equal(path, "pulls")
    assert.ok(args.includes("draft=true"))
    writes++
    pr = { number: 13, state: "open", draft: true, body: args.find((arg) => arg.startsWith("body="))! }
    return pr
  }
  await exclusive(state, async (db) => {
    enqueue(db, base, [])
    const attempt = () => draft(root, state, base, source, db, request)
    assert.deepEqual(await attempt(), { action: "opened", number: 13 })
    assert.equal(await attempt(), "current")
    assert.ok(pr)
    pr.draft = false
    assert.equal(await attempt(), "in-review")
    pr.state = "closed"
    assert.equal(await attempt(), "held")
    assert.equal(writes, 1)
    assert.equal(cursor(db), base)
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM jobs").get()?.n, 0)
    assert.equal(git(root, "ls-remote", "--tags", "origin"), "")
    const ref = "refs/heads/" + branch(base)
    git(root, "fetch", "origin", ref)
    assert.equal(git(root, "show", "-s", "--format=%ae", "FETCH_HEAD"), "publisher@example.org")
    git(root, "checkout", "FETCH_HEAD", "--", manifest)
    const merged = commit("release: deploy mvp")
    const linked = {
      merged_at: "2026-12-19",
      merge_commit_sha: merged,
      head: { ref: branch(base), sha: git(root, "rev-parse", "FETCH_HEAD"), repo: { full_name: repo } },
      base: { ref: "main", repo: { full_name: repo } }
    }
    assert.equal(await draft(root, state, base, merged, db, () => [linked]), "awaiting-delivery")
    assert.equal(cursor(db), base)
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM jobs").get()?.n, 0)
    mkdirSync(join(root, "packages/ci"), { recursive: true })
    writeFileSync(join(root, "packages/ci/package.json"), JSON.stringify({ version: release.version }))
    const changed = commit("change package")
    enqueue(db, merged, [{ ...release, sha: merged }])
    assert.equal(await draft(root, state, merged, changed, db, request), "awaiting-release")
    const plan = propose(root, merged, changed)!
    const calls: string[][] = []
    const run = async (_: string, args: string[]) => {
      calls.push(args)
      return ""
    }
    await prepareCandidate(root, plan, true, run)
    assert.ok(calls.some((a) => a[1]?.endsWith("set-release-version.mjs") && a.includes("--check")))
    assert.ok(calls.some((a) => a[1]?.endsWith("generate-changelog.mjs") && a.includes("--check")))
    assert.ok(!calls.some((a) => a[1]?.endsWith("cut-release.mjs")))
    await prepareCandidate(root, { ...plan, npm: "1.0.0-rc.30" }, true, run)
    assert.deepEqual(calls.at(-1), ["node", ".smithers/flows/release/cut-release.mjs", "1.0.0-rc.30"])
    await assert.rejects(prepareCandidate(root, { ...plan, npm: "1.0.0" }, true, run), /Expected an RC/)
  })
})
