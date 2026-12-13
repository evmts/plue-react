import { Story } from "@effect/ui/testing"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import {
  App, AppMessage, CopyPairingCmd, CreateChangesetCmd, LoadSession, MergeChangesetCmd,
  MintMcpTokenCmd, OpenWorkspaceForRoute,
} from "../src/ui/App.ts"
import { AppRoute } from "../src/ui/routes.ts"

const user = { id: "dev:will", login: "will", role: "maintainer" as const, avatarUrl: "" }
const quota = { activeSandboxes: 1, maxSandboxes: 2, forksToday: 0, maxForksPerDay: 10, computeMinutesToday: 0, maxComputeMinutesPerDay: 100, unlimited: false }
const repo = { org: "smithersai", repo: "smithers", defaultBranch: "main" }
const sandbox = {
  id: "fork", kind: "repo" as const, repo, branch: "work", isMain: false, parentSandboxId: "main",
  ownerId: user.id, ownerLogin: user.login, status: "ready" as const, headCommit: null, commits: [],
  lease: { driver: null, viewers: [], acquiredAt: null }, createdAt: 1, updatedAt: 1,
}
const changeset = {
  id: "cs_created", repo, sandboxId: sandbox.id, branch: sandbox.branch, baseBranch: "main",
  parentChangesetId: null, title: "First", status: "open" as const, commits: [], authorId: user.id,
  authorLogin: user.login, stackIndex: 0, createdAt: 1, mergedAt: null,
}
const routeVersion = 0
const setup = Effect.gen(function* () {
  const story = yield* Story.make(App, { route: AppRoute.App() })
  story.resolve(LoadSession, AppMessage.SessionLoaded({ info: { authenticated: true, authMode: "dev", quota, user } }))
    .resolve(OpenWorkspaceForRoute, AppMessage.WorkspaceLoaded({ routeVersion, activeSandbox: sandbox, sandboxes: [sandbox], changesets: [], quota }))
  return story
})

describe("concurrent shell requests", () => {
  it("keeps a pending create and the next draft through a clipboard failure", () => {
    Effect.gen(function* () {
      const story = yield* setup
      story.send(AppMessage.ClickedMintMcp())
      story.resolve(MintMcpTokenCmd, AppMessage.McpTokenMinted({
        routeVersion, attemptId: story.current.model.mintAttempt!, mcpUrl: "/api/mcp", cliCommand: "attach",
      }))
      story.send(AppMessage.ChangedChangesetTitle({ value: "First" }))
        .send(AppMessage.ClickedCreateChangeset()).keepPending(CreateChangesetCmd)
      const attemptId = story.current.model.creatingChangeset!.attemptId
      story.send(AppMessage.ClickedCopyPairing({ target: "token" }))
      story.resolve(CopyPairingCmd, AppMessage.CopyFailed({
        routeVersion, attemptId: story.current.model.copyAttempt!, message: "Copy failed",
      }))
      expect(story.current.model.error).toBe("Copy failed")
      expect(story.current.model.creatingChangeset?.attemptId).toBe(attemptId)
      story.send(AppMessage.ChangedChangesetTitle({ value: "Next" }))
        .send(AppMessage.ClickedCreateChangeset())
        .resolve(CreateChangesetCmd, AppMessage.ChangesetCreated({ routeVersion, attemptId, changeset }))
        .expectNone()
      expect(story.current.model.creatingChangeset).toBeNull()
      expect(story.current.model.changesetTitle).toBe("Next")
      expect(story.current.model.error).toBe("Copy failed")
      expect(story.current.model.changesets).toEqual([changeset])
    }).pipe(Effect.scoped, Effect.runSync)
  })

  it("reuses the saved create ID but ignores late completions on retry", () => {
    Effect.gen(function* () {
      const story = yield* setup
      story.send(AppMessage.ChangedChangesetTitle({ value: " First " })).send(AppMessage.ClickedCreateChangeset())
      const requestId = story.current.model.createRequest!.requestId
      const attemptId = story.current.model.creatingChangeset!.attemptId
      story.resolve(CreateChangesetCmd, AppMessage.CreateFailed({ routeVersion, attemptId, message: "Retry" }))
        .send(AppMessage.ClickedCreateChangeset()).keepPending(CreateChangesetCmd)
        .send(AppMessage.ChangesetCreated({ routeVersion, attemptId, changeset }))
        .send(AppMessage.CreateFailed({ routeVersion, attemptId, message: "stale" }))
      expect(story.current.model.createRequest?.requestId).toBe(requestId)
      expect(story.current.model.changesets).toEqual([])
      expect(story.current.model.error).toBeNull()
      story.resolve(CreateChangesetCmd, AppMessage.ChangesetCreated({
        routeVersion, attemptId: story.current.model.creatingChangeset!.attemptId, changeset,
      })).expectNone()
      expect(story.current.model.changesetTitle).toBe("")
    }).pipe(Effect.scoped, Effect.runSync)
  })

  it("settles only the failed merge and ignores a stale failure", () => {
    Effect.gen(function* () {
      const story = yield* setup
      story.send(AppMessage.ClickedMergeChangeset({ changesetId: "a" })).keepPending(MergeChangesetCmd)
        .send(AppMessage.ClickedMergeChangeset({ changesetId: "b" }))
      const [first, second] = story.current.model.mergingChangesets
      const failed = AppMessage.MergeFailed({ routeVersion, attemptId: first!.attemptId, message: "Failed" })
      story.keepPending(MergeChangesetCmd.make({ ...second!, routeVersion }))
        .resolve(MergeChangesetCmd.make({ ...first!, routeVersion }), failed)
        .send(AppMessage.ClickedMergeChangeset({ changesetId: "b" }))
      expect(story.current.model.mergingChangesets).toEqual([second])
      story.send(AppMessage.ClickedMergeChangeset({ changesetId: "a" }))
      const retry = story.current.model.mergingChangesets[1]!
      story.keepPending(MergeChangesetCmd.make({ ...retry, routeVersion })).send(failed)
      expect(story.current.model.mergingChangesets.map(m => m.changesetId)).toEqual(["b", "a"])
      expect(story.current.model.error).toBeNull()
      story.resolve(MergeChangesetCmd.make({ ...second!, routeVersion }), AppMessage.ChangesetMerged({
        routeVersion, attemptId: second!.attemptId, changeset: { ...changeset, id: "b", status: "merged" },
        mainSandbox: { ...sandbox, id: "main", isMain: true, branch: "main" },
      }))
      expect(story.current.model.mergingChangesets).toEqual([retry])
      story.resolve(MergeChangesetCmd, AppMessage.MergeFailed({ routeVersion, attemptId: retry.attemptId, message: "Retry failed" }))
        .expectNone()
      expect(story.current.model.mergingChangesets).toEqual([])
    }).pipe(Effect.scoped, Effect.runSync)
  })
})
