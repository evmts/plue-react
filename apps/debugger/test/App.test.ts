// @vitest-environment happy-dom
/**
 * The debugger's view logic as pure steps: which records it asks for, how
 * "into" and "out" move between a run and its child, and what the keys do.
 */
import { HtmlCommand } from "@effect/ui/html"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator, Story } from "@effect/ui/testing"
import { assert, describe, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import type * as Schemas from "../src/catalog/Schemas.ts"
import { App, LoadLists, LoadView, Message, StartRun } from "../src/ui/App.ts"

type RunView = typeof Schemas.RunView.Type

const source = ["export const Build = Flow.make(\"demo/build\", {", "  body: () => Compile.call({})", "})", "export default Flow.make(\"demo\", {", "  body: () => Build.child({})", "})"].join("\n")

const root: RunView = {
  runId: "demo-1",
  rootRunId: "demo-1",
  scriptId: "demo",
  revision: 2,
  skill: null,
  flow: "demo",
  status: "completed",
  createdAtMs: 1000,
  startedAtMs: 1000,
  finishedAtMs: 3000,
  input: "{\"target\":\"a\"}",
  result: "\"ok\"",
  failure: null,
  stack: [{ runId: "demo-1", flow: "demo", status: "completed", line: 4, callLine: null }],
  steps: [{
    nodeId: "root.flow",
    kind: "child",
    tag: "demo/build",
    status: "completed",
    line: 5,
    handlerLine: null,
    childRunId: "child-1",
    scheduledAtMs: 1000,
    settledAtMs: 2500,
    output: "\"ok\"",
    attempts: []
  }],
  source: { text: source, line: 4, endLine: 6 },
  events: [{ seq: 0, type: "run-decision", atMs: 1000, text: "created" }]
}

const child: RunView = {
  ...root,
  runId: "child-1",
  flow: "demo/build",
  stack: [...root.stack, { runId: "child-1", flow: "demo/build", status: "completed", line: 1, callLine: 5 }],
  steps: [{
    nodeId: "root.flow",
    kind: "action",
    tag: "demo/compile",
    status: "completed",
    line: 2,
    handlerLine: null,
    childRunId: null,
    scheduledAtMs: 1100,
    settledAtMs: 2400,
    output: "\"ok\"",
    attempts: [
      { attempt: 1, state: "failed", startedAtMs: 1100, finishedAtMs: 1500, error: "Flaky", outcome: null },
      { attempt: 2, state: "succeeded", startedAtMs: 1900, finishedAtMs: 2400, error: null, outcome: "\"ok\"" }
    ]
  }],
  source: { text: source, line: 1, endLine: 3 }
}

const lists = Message.LoadedLists({
  scripts: [{ id: "demo", description: "A demo.", revision: 2, savedAt: "2026-11-29T00:00:00.000Z", runs: 1, running: 0 }],
  runs: [{ runId: "demo-1", scriptId: "demo", revision: 2, skill: null, status: "completed", createdAtMs: 1000, finishedAtMs: 3000 }]
})

/** A frame arriving: its view, then the scroll to its current line. */
const arrive = <S extends { resolve: (...args: Array<any>) => S }>(s: S, view: RunView): S =>
  s.resolve(LoadView, Message.LoadedView({ view })).resolve(HtmlCommand.ScrollIntoView, { found: true })

describe("App", () => {
  it.effect("opens the newest run once the lists load, and reads a settled run only once", () =>
    Effect.gen(function*() {
      const s = yield* Story.make(App, {})
      s.expectExact(LoadLists)
      assert.isFalse(s.model.loaded)
      s.resolve(LoadLists, lists).expectExact(LoadView)
      assert.deepStrictEqual(s.pending[0]!.command.args, { runId: "demo-1" })
      arrive(s, root)
      assert.strictEqual(s.model.view?.runId, "demo-1")
      assert.strictEqual(s.model.step, 0)
      // A tick refreshes the lists but not a completed frame.
      s.send(Message.Ticked()).expectExact(LoadLists)
      // A second tick while that read is in flight asks for nothing, so a slow read is never replaced.
      s.send(Message.Ticked())
      assert.strictEqual(s.pending.length, 1)
      s.resolve(LoadLists, lists)
      assert.isFalse(s.model.listing)
    }))

  it.effect("keeps polling a frame that is still running", () =>
    Effect.gen(function*() {
      const s = yield* Story.make(App, {})
      arrive(s.resolve(LoadLists, lists), { ...root, status: "running" })
      s.send(Message.Ticked())
      assert.deepStrictEqual(s.pending.map((entry) => entry.command.args), [{}, { runId: "demo-1" }])
      // The same frame again: its records refresh in place, with no scroll.
      s.resolve(LoadLists, lists).resolve(LoadView, Message.LoadedView({ view: root }))
      assert.strictEqual(s.model.view?.status, "completed")
    }))

  it.effect("steps into a child run and back out onto the call that started it", () =>
    Effect.gen(function*() {
      const s = yield* Story.make(App, {})
      arrive(s.resolve(LoadLists, lists), root)
      s.send(Message.SteppedInto()).expectExact(LoadView)
      assert.strictEqual(s.model.frame, "child-1")
      assert.isNull(s.model.view)
      arrive(s, child)
      assert.strictEqual((s.model.view as RunView | null)?.flow, "demo/build")
      // An action has no child: stepping into it changes nothing.
      s.send(Message.SteppedInto())
      assert.strictEqual(s.model.frame, "child-1")
      s.send(Message.SteppedOut())
      assert.strictEqual(s.model.frame, "demo-1")
      assert.strictEqual(s.model.cameFrom, "child-1")
      arrive(s, root)
      assert.strictEqual(s.model.step, 0)
      assert.isNull(s.model.cameFrom)
      // The root has no caller.
      s.send(Message.SteppedOut())
      assert.strictEqual(s.model.frame, "demo-1")
    }))

  it.effect("opens a script on its newest run", () =>
    Effect.gen(function*() {
      const s = yield* Story.make(App, {})
      const two = Message.LoadedLists({
        scripts: lists.scripts,
        runs: [{ ...lists.runs[0]!, runId: "other-9", scriptId: "other" }, ...lists.runs]
      })
      s.resolve(LoadLists, two).resolve(LoadView, Message.FailedView({ runId: "other-9", message: "run_not_found" }))
      s.send(Message.SelectedScript({ scriptId: "demo" })).expectExact(LoadView)
      assert.strictEqual(s.model.frame, "demo-1")
      arrive(s, root)
      // Already open, or a script with no run: nothing to load.
      s.send(Message.SelectedScript({ scriptId: "demo" }))
      s.send(Message.SelectedScript({ scriptId: "never-run" }))
      assert.strictEqual(s.model.frame, "demo-1")
    }))

  it.effect("drops a view that arrives for a frame the person already left", () =>
    Effect.gen(function*() {
      const s = yield* Story.make(App, {})
      arrive(s.resolve(LoadLists, lists), root)
      s.send(Message.SteppedInto())
      s.resolve(LoadView, Message.LoadedView({ view: root }))
      assert.isNull(s.model.view)
      s.send(Message.Ticked())
      arrive(s.resolve(LoadLists, lists), child)
      assert.strictEqual((s.model.view as RunView | null)?.runId, "child-1")
    }))

  it.effect("reruns the root run's script with the same input, and reports a refusal", () =>
    Effect.gen(function*() {
      const s = yield* Story.make(App, {})
      arrive(s.resolve(LoadLists, lists), root)
      s.send(Message.RequestedRerun()).expectExact(StartRun)
      assert.deepStrictEqual(s.pending[0]!.command.args, { scriptId: "demo", revision: 2, input: "{\"target\":\"a\"}" })
      s.resolve(StartRun, Message.FailedStart({ message: "revision_busy: wait" }))
      assert.strictEqual(s.model.error, "revision_busy: wait")
      s.send(Message.RequestedRerun()).resolve(StartRun, Message.StartedRun({ runId: "demo-2" }))
      assert.strictEqual(s.model.frame, "demo-2")
      s.resolve(LoadLists, lists).resolve(LoadView, Message.FailedView({ runId: "demo-2", message: "run_not_found" }))
      assert.strictEqual(s.model.viewError, "run_not_found")
    }))

  it.effect("shows a skeleton while loading, then the empty state", () =>
    Effect.gen(function*() {
      const s = yield* HtmlScene.make(App, {})
      s.expect(Locator.text("No runs yet")).toHaveCount(0)
      s.resolve(LoadLists, Message.LoadedLists({ scripts: [], runs: [] }))
      s.expect(Locator.text("No scripts saved")).toExist()
      s.expect(Locator.text("No runs yet")).toHaveCount(2)
    }))

  it.effect("leaves Enter to the focused control", () =>
    Effect.gen(function*() {
      const s = yield* HtmlScene.make(App, {})
      arrive(s.resolve(LoadLists, lists), root)
      s.fireDocument("keydown", { key: "Enter" }).expectIgnored()
      s.expect(HtmlLocator.role("button", { name: "↑ Out" })).toBeDisabled()
    }))

  it.effect("says so when the debugger does not answer", () =>
    Effect.gen(function*() {
      const s = yield* HtmlScene.make(App, {})
      s.resolve(LoadLists, Message.FailedLists({ message: "The debugger is not answering" }))
      s.expect(HtmlLocator.role("alert")).toHaveText("The debugger is not answering")
    }))

  it.effect("keeps the current line and frame in sync across keyboard, inspector and toolbar actions", () =>
    Effect.gen(function*() {
      const s = yield* HtmlScene.make(App, {})
      arrive(s.resolve(LoadLists, lists), root)
      s.expect(Locator.text("  body: () => Build.child({})")).toExist()
      s.expect(HtmlLocator.role("button", { name: "↓ Into" })).toBeDisabled(false)
      s.expect(HtmlLocator.role("button", { name: "↑ Out" })).toBeDisabled()
      s.fireDocument("keydown", { key: "i" }).expectExact(LoadView)
      arrive(s, child)
      s.expect(Locator.text("1  failed  Flaky")).toExist()
      s.expect(HtmlLocator.role("button", { name: "↓ Into" })).toBeDisabled()
      s.fireDocument("keydown", { key: "Escape" }).expectExact(LoadView)
      arrive(s, root)
      s.expect(HtmlLocator.role("button", { name: "↑ Out" })).toBeDisabled()
      const control = (name: string) => HtmlLocator.role("button", { name })
      s.click(control("Step into →")).expectExact(LoadView)
      arrive(s, child)
      s.expect(control("↻ Rerun")).toBeDisabled()
      s.click(control("↑ Out")).expectExact(LoadView)
      arrive(s, root)
      s.click(control("↓ Into")).expectExact(LoadView)
      arrive(s, child)
      s.click(control("↑ Out")).expectExact(LoadView)
      arrive(s, root)
      s.click(control("↻ Rerun")).expectExact(StartRun)
      s.resolve(StartRun, Message.FailedStart({ message: "revision_busy: wait" }))
      s.expect(HtmlLocator.role("alert")).toHaveText("revision_busy: wait")
    }))
})
