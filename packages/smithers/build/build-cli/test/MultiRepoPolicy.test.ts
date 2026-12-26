import * as ExecSandbox from "@smthrs/targets/ExecSandbox"
import { Effect } from "effect"
import * as Fs from "node:fs/promises"
import * as NodePath from "node:path"
import { describe, expect, it } from "vitest"
import { approvalRevision, openPackageIndex } from "../src/Cli.ts"
import {
  executeEffect,
  ExecutionServices,
  executionServicesLive,
  sandboxRequest
} from "../src/internal/PackageRunner.ts"
import * as PackageExec from "../src/PackageExec.ts"
import { serveCli, workspace } from "./helpers/MultiRepoWorkspace.ts"
import { serve } from "./helpers/ServeCli.ts"

describe("opaque local repositories", () => {
  it("runs an approval-required child target against the parent's approval store", async () => {
    const root = await workspace()
    const child = NodePath.join(root, "child")
    await Fs.writeFile(
      NodePath.join(child, "PACKAGE.ts"),
      `import { Smithers as S } from "@smthrs/targets"

export const Package = S.Package({
  targets: {
    deploy: S.Shell.Run({
      bin: S.Runtime.bin,
      args: ["-e", "console.log('child deployed')"],
      approval: "required",
      sandbox: "none"
    })
  }
})
`
    )
    await Fs.writeFile(
      NodePath.join(root, "PACKAGE.ts"),
      `import { Smithers as S } from "@smthrs/targets"

export const Package = S.Package({ targets: { childDeploy: S.Repo.Target("child", "//:deploy") } })
`
    )
    const revision = await approvalRevision("//:deploy", { workspace: child }, {})
    const asked: Array<PackageExec.TargetApprovalRequest> = []
    const approved = new Set<string>()
    const approvals: PackageExec.TargetApprovals = {
      granted: async (request) => {
        asked.push(request)
        return approved.has(request.digest)
      }
    }
    const refused = await serve(root, ["run", "//:childDeploy"], { approvals })
    expect(refused.exitCode).toBe(1)
    expect(`${refused.output}${refused.logs}`).toContain("is not approved")
    expect(`${refused.output}${refused.logs}`).not.toContain("child deployed")
    // The child asked the parent's store, for its own root and revision.
    expect(asked).toContainEqual(revision)

    approved.add(revision.digest)
    const ran = await serve(root, ["run", "//:childDeploy"], { approvals })
    expect(ran.exitCode, `${ran.output}${ran.logs}`).toBe(0)
    expect(`${ran.output}${ran.logs}`).toContain("child deployed")
    // Two cold child CLIs per run (query, then execution).
  }, 240_000)
})

describe("explicit child CLI sandbox policy", () => {
  it("executes an explicitly unconfined child while the child enforces its own sandbox", async () => {
    const root = await workspace()
    const file = NodePath.join(root, "PACKAGE.ts")
    await Fs.writeFile(
      file,
      (await Fs.readFile(file, "utf8")).replace(
        "S.Repo.Target(\"child\", \"//:test\")",
        "S.Repo.Target(\"child\", \"//:test\", { sandbox: \"none\" })"
      )
    )
    const result = await serveCli(root, ["//:childTest"])
    expect(result.exitCode, result.stdout + result.stderr).toBe(0)
    expect(result.stderr).toContain("child repository echo")
    expect(result.stderr).not.toContain("outer child CLI runs unconfined")
  })
})

describe("repository target publication", () => {
  it("keeps a repository result local even when the node's sandbox request is enforceable (#5104)", async () => {
    const root = await workspace()
    const index = await openPackageIndex({ workspace: root })
    const options = { index, cacheDirectory: ".flows", verb: "auto" as const, patterns: ["//:childTest"] }
    const plan = await PackageExec.plan(options)
    const node = plan.nodes.get("//:childTest")!
    expect(node.rule).toBe("Repo.Target")
    // Without an enforceable request every result stays local and this proves nothing.
    expect(ExecSandbox.enforceable(sandboxRequest(node, plan.nodes, index.workspace, ".flows"), ExecSandbox.host()))
      .toBe(true)
    const shares = new Map<string, boolean | undefined>()
    const notes: Array<string> = []
    const result = await Effect.runPromise(
      executeEffect(plan, {
        ...options,
        log: (line) => notes.push(line),
        // Present so the publisher reports what it withholds; the store below never reaches it.
        remoteCache: {
          endpoint: "http://127.0.0.1:9/cache",
          credentials: { _tag: "shared", tokenEnv: "FIXTURE_CACHE_TOKEN" },
          readToken: () => undefined,
          writeToken: () => undefined,
          publishNamespace: undefined
        }
      }).pipe(Effect.provideService(ExecutionServices, {
        ...executionServicesLive,
        cache: (settings) =>
          executionServicesLive.cache({ ...settings, endpoint: undefined }).pipe(Effect.map((store) => ({
            ...store,
            put: (key, value, putOptions) => {
              shares.set(value.label, putOptions?.shared)
              return store.put(key, value, putOptions)
            }
          })))
      }))
    )
    expect(result.ok, JSON.stringify(result.results)).toBe(true)
    expect(Object.fromEntries(shares)).toEqual({ "//:childTest": false })
    expect(notes.join("\n")).toContain("smthrs: remote cache publication skipped: //:childTest ran unconfined")
    // One child query to plan and one child execution.
  }, 240_000)
})
