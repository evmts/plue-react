import type { Outbox } from "@smthrs/effect-tanstack-db"
import { Context, Effect, Exit, Fiber, Layer, Logger, Metric, Option, Ref, Scope, Stream } from "effect"
import * as Arr from "effect/Array"
import { FetchHttpClient } from "effect/http"
import { SqlClient } from "effect/sql"
import { afterEach, describe, expect, test, vi } from "vitest"
import { shaOf } from "../../../worker/test/branch"
import { dispatches, FlowDispatch } from "../../flows/dispatch.vibe"
import {
  type NodeDevice,
  nodeDevice,
  openFaultyTab,
  openTab,
  openTestApp,
  type TabOptions,
  TestChatApi
} from "../../test/chatApi"
import { QuestionFaults } from "../../test/faults"
import { failRestore } from "../../test/restoreFailure"
import { AuthStore, SESSION } from "../auth/store.vibe"
import { Branch } from "../branch/branch.vibe"
import { BranchStore } from "../branch/store.vibe"
import { ConversationOwners } from "../conversations/owners"
import { role as readRole } from "../repo/actions.vibe"
import { replaceRole, RepoStore } from "../repo/store.vibe"
import { ViewsStore } from "../views/store"
import { ask, copyableText, retryAnswer, setDraft, show, takeBack } from "./actions"
import { Chat } from "./chat"
import { COULDNT_ANSWER, QUESTIONS_ROUTE } from "./contract"
import { firstAnswerText } from "./metrics"
import { HOME_DRAFT, PLACE } from "./schema"
import { SharedPrompt } from "./sharedPrompt"
import { chatConfig, ChatStore, confirmDelivery, timeFirstText } from "./store"
import { postgresTime, timeOf } from "./view"
import { ChatWrites, keepUnsent } from "./writes"

// Message controls on the app's own layer (docs/features/chat.md#message-controls), driven as React drives them: Copy
// and Edit through their flows on a device whose engine leads, the saved draft across a reload, and each message's
// time. Real ChatApi, Postgres, Electric and outbox; only the model is scripted, and an unhappy path gets the faulty
// ChatApi client or engine (src/test/faults.ts).

const runtimes: Array<{ dispose: () => Promise<void> }> = []
afterEach(async () => {
  for (const runtime of runtimes.splice(0).reverse()) await runtime.dispose()
})

const quick: TabOptions = {
  unreachableAfter: "300 millis",
  confirmWithin: "1 second",
  shard: { follow: "20 millis", within: "2 seconds" }
}

const until = (assertion: () => void | Promise<void>, timeout = 15_000) =>
  vi.waitFor(assertion, { timeout, interval: 20 })

/** A ChatApi for the test, and a device of its own whose engine runs this device's flows. */
const openApi = async () => {
  const runtime = openTestApp({ answers: false })
  runtimes.push(runtime)
  const api = await runtime.runPromise(Effect.service(TestChatApi))
  return { api, device: nodeDevice({ agent: api }) }
}

/** A tab on `device`, faulty when asked, as React reads it. Opening another on the same device is a reload. */
const openOn = async (api: TestChatApi["Service"], device: NodeDevice, faulty = false, options: TabOptions = {}) => {
  const runtime = faulty
    ? openFaultyTab(api, { ...quick, ...options, host: device })
    : openTab(api, { ...quick, ...options, host: device })
  runtimes.push(runtime)
  const { queries, actions } = await runtime.runPromise(Effect.service(Chat))
  const store = await runtime.runPromise(Effect.service(ChatStore))
  // Establish this home's authorized origin before queuing local text, even when only the outbox is offline.
  await runtime.runPromise(store.messages.whole)
  for (const query of [store.shown, store.queued, store.composerState, store.connectionState, store.historyState]) {
    query.tanstack.startSyncImmediate()
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const run = <A, E>(effect: Effect.Effect<A, E, any>) => runtime.runPromise(effect as never) as Promise<A>
  return {
    queries,
    actions,
    store,
    runtime,
    run,
    shown: () => queries.conversation.toArray.map(({ role, status, text }) => `${role} ${status} ${text}`),
    composer: () => queries.composer.toArray[0],
    /** Dispatches `name` from this tab through `door`, and answers how it ended. */
    dispatch: (name: "chat/copy" | "chat/edit", payload: object, door: "slash" | "button") =>
      runtime.runPromise(
        Effect.gen(function*() {
          return yield* Effect.result((yield* FlowDispatch).dispatch(name, payload as never, { door }))
        })
      ),
    count: (attributes: Record<string, string>) =>
      runtime.runSync(Metric.value(Metric.withAttributes(dispatches, attributes))).count,
    close: () => runtime.dispose()
  }
}

type Tab = Awaited<ReturnType<typeof openOn>>

/**
 * A ChatApi and a device whose outbox's network starts offline, behind a switch: the outbox sends nothing while it is
 * off, as a browser's outbox waits for the `online` event. A detector the test controls, in place of the device's
 * always-online one (test.faults-by-injection).
 */
const openOffline = async () => {
  const { api, device } = await openApi()
  const listeners = new Set<() => void>()
  let online = false
  const detector: Outbox.Online = {
    subscribe: (listener) => (listeners.add(listener), () => void listeners.delete(listener)),
    notifyOnline: () => listeners.forEach((listener) => listener()),
    isOnline: () => online,
    dispose: () => listeners.clear()
  }
  return {
    api,
    device: { ...device, outbox: { ...device.outbox, online: detector } } as NodeDevice,
    network: {
      online: () => {
        online = true
        detector.notifyOnline()
      },
      offline: () => void (online = false)
    }
  }
}

/** Asks `text` and completes it through the attached agent. */
const answered = async (tab: Tab, api: TestChatApi["Service"], text: string, answer: string) => {
  const result = await tab.actions.ask(text)
  if (!result.asked) throw new Error(result.reason)
  const attached = await tab.run(api.attachFor(result.questionId))
  expect(await attached.respond(answer)).toEqual({ answered: true, answerId: result.answerId })
  await until(() => expect(tab.shown().slice(-2)).toEqual([`user done ${text}`, `assistant done ${answer}`]), 25_000)
  return result
}

describe("Copy", () => {
  test(
    "Copy on a message puts its text on this tab's clipboard through chat/copy; /copy copies the latest answer",
    async () => {
      const { api, device } = await openApi()
      const tab = await openOn(api, device)
      const first = await answered(tab, api, "hello", "Hi there")
      await answered(tab, api, "and again", "Hi again")

      await tab.actions.copy(first.answerId)
      await tab.actions.copy(first.questionId)
      expect(device.copied).toEqual(["Hi there", "hello"])
      expect(tab.count({ flow: "chat/copy", door: "button", outcome: "done" })).toBe(2)

      const slash = await tab.dispatch("chat/copy", {}, "slash")
      expect(slash).toMatchObject({ _tag: "Success", success: { _tag: "Done", value: { copied: true } } })
      expect(device.copied.at(-1)).toBe("Hi again")
    },
    60_000
  )

  test("a message this tab doesn't show is not copied: Copy rejects, and the flow fails MessageNotFound", async () => {
    const { api, device } = await openApi()
    const tab = await openOn(api, device)
    await expect(tab.actions.copy("no-such-message")).rejects.toMatchObject({ _tag: "NotCopied" })
    const latest = await tab.dispatch("chat/copy", {}, "slash")
    expect(latest).toMatchObject({
      _tag: "Success",
      success: { _tag: "Failed", error: { _tag: "@smthrs/mvp/chat/MessageNotFound" } }
    })
    expect(device.copied).toEqual([])
  })

  test("a clipboard that refuses fails the copy, and Copy rejects", async () => {
    const { api } = await openApi()
    const device = nodeDevice({ agent: api, clipboard: () => Promise.reject(new Error("denied")) })
    const tab = await openOn(api, device)
    const { answerId } = await answered(tab, api, "hello", "Hi")
    await expect(tab.actions.copy(answerId)).rejects.toMatchObject({ _tag: "NotCopied" })
    const copied = await tab.dispatch("chat/copy", { messageId: answerId }, "button")
    expect(copied).toMatchObject({ _tag: "Success", success: { _tag: "Done", value: { copied: false } } })
  })

  test("only finished messages copy: not an answer still streaming, a failed one, or a view", async () => {
    const { api, device } = await openApi()
    const tab = await openOn(api, device)
    const asked = await tab.actions.ask("hello")
    if (!asked.asked) throw new Error(asked.reason)
    const { answerId } = asked
    const attach = await tab.run(api.attachFor(asked.questionId))
    expect(await attach.read()).toMatchObject({
      messages: expect.arrayContaining([expect.objectContaining({ id: answerId, status: "streaming" })]),
    })
    // An answer still streaming is not copied.
    await until(() => expect(tab.shown()).toEqual(["user done hello", "assistant streaming "]))
    expect(await tab.run(copyableText(answerId))).toEqual(Option.none())
    expect(await tab.run(copyableText())).toEqual(Option.none())
    expect(await tab.run(copyableText("hello"))).toEqual(Option.none())
    // A persisted answer from before BYOA can still be failed.
    await tab.run(api.github.run(Effect.flatMap(SqlClient.SqlClient, (sql) =>
      sql`UPDATE messages SET status = 'failed', failure = 'model_error', text = ${COULDNT_ANSWER} WHERE id = ${answerId}`)))
    await tab.run(api.bridgeExchange(asked.questionId))
    await until(() => expect(tab.shown().at(-1)).toBe(`assistant failed ${COULDNT_ANSWER}`))
    expect(await tab.run(copyableText(answerId))).toEqual(Option.none())
  })
})

describe("Edit on a queued question", () => {
  test("takes a question the outbox hasn't sent back to the composer; it is never sent, and the edit is", async () => {
    const { api, device, network } = await openOffline()
    const tab = await openOn(api, device, true)
    const faults = await tab.run(Effect.service(QuestionFaults))
    // Offline, the question waits in the outbox, queued, once this tab leads it.
    const first = await tab.actions.ask("frist question")
    if (!first.asked) throw new Error(first.reason)
    await until(() => expect(tab.shown()).toEqual(["user queued frist question"]))

    const edited = await tab.dispatch("chat/edit", { questionId: first.questionId }, "button")
    expect(edited).toMatchObject({ _tag: "Success", success: { _tag: "Done", value: { edited: true } } })
    expect(tab.composer()).toMatchObject({ open: true, draft: "frist question" })
    await until(() => expect(tab.shown()).toEqual([]))
    // The device keeps the edited text as the draft.
    await until(() => expect(device.stored("chat-drafts")).toBe(1))

    // Online, the outbox sends only the edit: the question taken back never reaches Postgres.
    await tab.run(faults.failNext("invalid_response"))
    tab.actions.setDraft("first question")
    const replacement = await tab.actions.ask("first question")
    if (!replacement.asked) throw new Error(replacement.reason)
    tab.actions.setDraft("next")
    network.online()
    await until(() => expect(tab.shown().slice(0, 1)).toEqual(["user done first question"]))
    const rows = await tab.run(api.rows)
    expect(rows.map(({ text }) => text).filter((text) => text !== "")).toEqual(["first question"])
    // A lost receipt may redeliver the replacement; every attempt must keep its identity and exclude the withdrawn text.
    await until(async () => expect((await tab.run(faults.asked)).length).toBeGreaterThanOrEqual(2))
    const attempted = await tab.run(faults.asked)
    expect(new Set(attempted.map(({ id }) => id))).toEqual(new Set([replacement.questionId]))
    expect(new Set(attempted.map(({ answerId }) => answerId))).toEqual(new Set([replacement.answerId]))
    expect(new Set(attempted.map(({ text }) => text))).toEqual(new Set(["first question"]))

    // The draft typed after it is the one a reload finds.
    await until(() => expect(tab.composer()).toMatchObject({ draft: "next", saved: true }))
    await tab.close()
    const again = await openOn(api, device, true)
    await until(() => expect(again.composer()).toMatchObject({ draft: "next" }))
  })

  test.each([
    { status: "queued", navigate: false },
    { status: "queued", navigate: true },
    { status: "unsent", navigate: false },
    { status: "unsent", navigate: true },
  ])("Edit awaits a durable draft and recovers a refused save after reload ($status, navigated: $navigate)", async ({ status, navigate }) => {
    const { api, device, network } = await openOffline()
    let armed = false
    let refuse = false
    let release!: () => void
    let started!: () => void
    const saving = new Promise<void>((resolve) => { started = resolve })
    const gate = new Promise<void>((resolve) => { release = resolve })
    const faulty = {
      ...device,
      persistence: {
        ...device.persistence,
        open: async () => {
          const database = await device.persistence.open()
          return { ...database, execute: async <T>(sql: string, params?: ReadonlyArray<unknown>) => {
            if (armed && /INSERT INTO/i.test(sql)) {
              started()
              await gate
              if (refuse) throw new Error("SQLITE_FULL")
            }
            return database.execute<T>(sql, params)
          } }
        },
      },
    } as NodeDevice
    const tab = await openOn(api, faulty)
    // Open both windows before pausing the draft's database transaction.
    await tab.run(show("other-conversation"))
    await tab.run(show(null))
    let questionId: string
    if (status === "unsent") {
      questionId = crypto.randomUUID()
      await tab.run(Effect.flatten(keepUnsent(tab.store.unsent, {
        v: 2, id: questionId, answerId: crypto.randomUUID(), text: "recover this question",
        queuedAt: Date.now(), homeConversationId: tab.store.home(),
      }, "refused")))
    } else {
      const asked = await tab.actions.ask("recover this question")
      if (!asked.asked) throw new Error(asked.reason)
      questionId = asked.questionId
    }
    await until(() => expect(tab.shown()).toEqual([`user ${status} recover this question`]))
    armed = true
    let finished = false
    const editing = tab.run(takeBack(questionId)).then((outcome) => { finished = true; return outcome })
    try {
      await saving
      const unsent = status === "unsent" ? ["user unsent recover this question"] : []
      await until(() => expect(tab.shown()).toEqual(unsent))
      expect(finished).toBe(false)
      expect(device.stored("chat-drafts")).toBe(0)
      const recovery = await tab.run(tab.store.outbox.parked)
      expect(recovery).toMatchObject(status === "unsent" ? [] : [{ reason: "withdrawn", rows: [{ text: "recover this question" }] }])
      expect(device.stored("chat-unsent")).toBe(unsent.length)
      if (navigate) {
        await tab.run(show("other-conversation"))
        expect(tab.composer()).toMatchObject({ draft: "" })
      }
      refuse = true
      release()
      expect(await editing).toBe("failed")
      expect(await tab.run(tab.store.outbox.parked)).toHaveLength(recovery.length)
      if (navigate) expect(tab.composer()).toMatchObject({ draft: "" })
      await tab.close()

      // The next tab recovers only from durable storage, before the network can send anything.
      const again = await openOn(api, device)
      await until(() => expect(again.shown()).toEqual(unsent))
      await until(() => expect(again.composer()).toMatchObject({ draft: status === "unsent" ? "" : "recover this question" }))
      expect([...device.storedRows("chat-drafts"), ...device.storedRows("chat-unsent")]).toMatchObject([
        { id: status === "unsent" ? questionId : HOME_DRAFT, text: "recover this question" },
      ])
      expect(await again.run(again.store.outbox.parked)).toEqual([])
      network.online()
      await again.run(again.store.outbox.retryNow)
      expect((await again.run(api.rows)).filter(({ text }) => text === "recover this question")).toEqual([])
      await again.run(show("other-conversation"))
      expect(again.composer()).toMatchObject({ draft: "" })
    } finally {
      refuse = true
      release()
      await editing
    }
  })

  test("Edit from the button, and /edit, take the latest waiting question, queued or unsent", async () => {
    const { api, device, network } = await openOffline()
    network.online()
    const tab = await openOn(api, device, true)
    const faults = await tab.run(Effect.service(QuestionFaults))
    await tab.run(faults.failNext("bad_request"))
    await tab.actions.ask("refused")
    await until(() => expect(tab.shown()).toEqual(["user unsent refused"]))
    const slash = await tab.dispatch("chat/edit", {}, "slash")
    expect(slash).toMatchObject({ _tag: "Success", success: { _tag: "Done", value: { edited: true } } })
    expect(tab.composer()).toMatchObject({ open: true, draft: "refused" })
    await until(() => expect(tab.shown()).toEqual([]))

    network.offline()
    const queued = await tab.actions.ask("queued")
    if (!queued.asked) throw new Error(queued.reason)
    await until(() => expect(tab.shown()).toEqual(["user queued queued"]))
    tab.actions.edit(queued.questionId)
    await until(() => expect(tab.composer()).toMatchObject({ draft: "queued" }))
    await until(() => expect(tab.shown()).toEqual([]))
    expect((await tab.run(faults.asked)).map(({ text }) => text)).toEqual(["refused"])
  })

  test("a question the outbox is sending stays where it is: it is sent, and the composer keeps its draft", async () => {
    const { api, device } = await openApi()
    // Hold the real admission response after ChatApi stores it, while the browser's send is still in flight.
    const stored = Promise.withResolvers<void>()
    const returnResponse = Promise.withResolvers<void>()
    const tab = await openOn(api, device, false, {
      transport: (fetch) => async (input, init) => {
        const request = new Request(input, init)
        const response = await fetch(request)
        if (request.method === "POST" && new URL(request.url).pathname === QUESTIONS_ROUTE && response.status === 202) {
          stored.resolve()
          await returnResponse.promise
        }
        return response
      },
    })
    try {
      const asked = await tab.actions.ask("on its way")
      if (!asked.asked) throw new Error(asked.reason)
      await stored.promise
      expect((await tab.run(api.rows)).map(({ text }) => text)).toContain("on its way")
      tab.actions.setDraft("typing")
      expect(await tab.run(takeBack(asked.questionId))).toBe("sent")
      expect(tab.composer()).toMatchObject({ draft: "typing" })
    } finally {
      returnResponse.resolve()
    }
    await until(() => expect(tab.shown()[0]).toBe("user done on its way"))
  })

  // medium-check on 14c0a18f: the shape delivered Postgres's copy before Edit read the rows, and Edit said not_found.
  test("a question Postgres already holds while its send is in flight is sent, not missing", async () => {
    const { api, device } = await openApi()
    const stored = Promise.withResolvers<void>()
    const returnResponse = Promise.withResolvers<void>()
    const tab = await openOn(api, device, false, {
      transport: (fetch) => async (input, init) => {
        const request = new Request(input, init)
        const response = await fetch(request)
        if (request.method === "POST" && new URL(request.url).pathname === QUESTIONS_ROUTE && response.status === 202) {
          stored.resolve()
          await returnResponse.promise
        }
        return response
      },
    })
    try {
      const asked = await tab.actions.ask("already stored")
      if (!asked.asked) throw new Error(asked.reason)
      await stored.promise
      await until(() => expect(tab.shown()).toContain("user done already stored"))
      tab.actions.setDraft("typing")
      expect(await tab.run(takeBack(asked.questionId))).toBe("sent")
      expect(tab.composer()).toMatchObject({ draft: "typing" })
    } finally {
      returnResponse.resolve()
    }
  })

  test("a question the device can't delete from its outbox stays queued: taking it back fails, and the draft stays", async () => {
    const { api, device } = await openOffline()
    // The outbox's storage refuses deletes, as a browser's IndexedDB can (test.faults-by-injection).
    const storage = { ...device.outbox.storage, delete: () => Promise.reject(new Error("storage refused the delete")) }
    const tab = await openOn(api, { ...device, outbox: { ...device.outbox, storage } } as NodeDevice)
    const asked = await tab.actions.ask("stuck")
    if (!asked.asked) throw new Error(asked.reason)
    await until(() => expect(tab.shown()).toEqual(["user queued stuck"]))
    tab.actions.setDraft("typing")

    expect(await tab.run(takeBack(asked.questionId))).toBe("failed")
    expect(tab.composer()).toMatchObject({ draft: "typing" })
    expect(tab.shown()).toEqual(["user queued stuck"])
  })

  test("a tab another tab took the outbox's lead from takes it back to take its question back", async () => {
    const { api, device, network } = await openOffline()
    const leads = async (tab: Tab) => Option.getOrThrow(await tab.run(Stream.runHead(tab.store.outbox.status))).leader
    const first = await openOn(api, device)
    const asked = await first.actions.ask("asked here")
    if (!asked.asked) throw new Error(asked.reason)
    await until(() => expect(first.shown()).toEqual(["user queued asked here"]))
    // Another tab on the device takes the lead, as the tab a person moves to does.
    const second = await openOn(api, device)
    await second.run(second.store.lead)
    await until(async () => expect(await leads(first)).toBe(false))

    expect(await first.run(takeBack(asked.questionId))).toBe("edited")
    expect(first.composer()).toMatchObject({ open: true, draft: "asked here" })
    expect(await leads(first)).toBe(true)
    await until(() => expect(first.shown()).toEqual([]))

    // Online, only what is asked next is sent: the question taken back never reaches Postgres.
    network.online()
    const next = await first.actions.ask("next")
    if (!next.asked) throw new Error(next.reason)
    await until(async () =>
      expect((await first.run(api.rows)).map(({ text }) => text).filter((text) => text !== "")).toEqual(["next"])
    )
  })

  test("nothing waiting is not_found", async () => {
    const { api, device } = await openApi()
    const tab = await openOn(api, device)
    expect(await tab.run(takeBack())).toBe("not_found")
    expect(await tab.run(takeBack("no-such-question"))).toBe("not_found")
  })
})

describe("the saved draft", () => {
  test("survives a reload, is kept per conversation, and goes once it is sent", async () => {
    const { api, device } = await openApi()
    const first = await openOn(api, device)
    first.actions.setDraft("half a thought")
    first.actions.setDraft("half a thought")
    await until(() => expect(device.stored("chat-drafts")).toBe(1))
    await first.close()

    // A reload: the draft is back in the composer.
    const second = await openOn(api, device)
    await until(() => expect(second.composer()).toMatchObject({ draft: "half a thought" }))
    expect(second.store.drafts.tanstack.get(HOME_DRAFT)).toMatchObject({ text: "half a thought" })

    // Each conversation keeps its own: the composer shows the draft of the conversation shown.
    await second.run(show("branch-a"))
    expect(second.composer()).toMatchObject({ draft: "" })
    // Copy reads the conversation shown: the branch's has no answer yet.
    expect(await second.run(copyableText())).toEqual(Option.none())
    second.actions.setDraft("branch draft")
    await second.run(show(null))
    expect(second.composer()).toMatchObject({ draft: "half a thought" })
    await second.run(show("branch-a"))
    expect(second.composer()).toMatchObject({ draft: "branch draft" })
    await until(() => expect(device.stored("chat-drafts")).toBe(2)) // Asking sends the draft and forgets it; clearing the draft forgets it too.
    await second.actions.ask("branch draft")
    expect(second.store.drafts.tanstack.has("branch-a")).toBe(false)
    await second.run(show(null))
    second.actions.setDraft("")
    await until(() => expect(device.stored("chat-drafts")).toBe(0))
  })

  test("the draft the device already keeps, typed again, writes nothing: it stays saved", async () => {
    const { api, device } = await openApi()
    const tab = await openOn(api, device)
    // Nothing kept, and nothing typed: nothing to write.
    await tab.run(setDraft(""))
    expect(tab.composer()).toMatchObject({ draft: "", saved: true })
    await tab.run(setDraft("same"))
    await until(() => expect(tab.composer()).toMatchObject({ draft: "same", saved: true }))

    await tab.run(setDraft("same"))

    expect(tab.composer()).toMatchObject({ draft: "same", saved: true })
    expect(device.stored("chat-drafts")).toBe(1)
  })

  test("a draft typed, changed, sent and typed again is the one a reload finds", async () => {
    const { api, device } = await openApi()
    const first = await openOn(api, device)
    first.actions.setDraft("typo")
    expect(first.composer()).toMatchObject({ draft: "typo", saved: false })
    first.actions.setDraft("fixed")
    await first.actions.ask("fixed")
    first.actions.setDraft("half a thought")
    // Saved once the device stored the latest draft; an earlier draft's write never marks a later one saved.
    await until(() => expect(first.composer()).toMatchObject({ draft: "half a thought", saved: true }))
    expect(device.stored("chat-drafts")).toBe(1)
    await first.close()
    const second = await openOn(api, device)
    await until(() => expect(second.composer()).toMatchObject({ draft: "half a thought" }))
  })

  test("a reload finds the draft after the person has typed: what they typed stays", async () => {
    const { api, device } = await openApi()
    const first = await openOn(api, device)
    first.actions.setDraft("kept")
    await until(() => expect(device.stored("chat-drafts")).toBe(1))
    await first.close()
    const second = await openOn(api, device)
    second.actions.setDraft("typed first")
    await second.run(Effect.andThen(Effect.service(ChatStore), (store) => store.drafts.restored))
    await new Promise((resolve) => setImmediate(resolve))
    expect(second.composer()).toMatchObject({ draft: "typed first" })
  })
})

describe("times", () => {
  test("Postgres' timestamps read as epoch milliseconds; anything else reads as none", () => {
    expect(postgresTime("2026-10-20 19:01:02.123456+00")).toBe(Date.UTC(2026, 9, 20, 19, 1, 2, 123))
    expect(postgresTime("2026-10-20 19:01:02+05:30")).toBe(Date.UTC(2026, 9, 20, 13, 31, 2))
    expect(postgresTime("2026-10-20T19:01:02.5Z")).toBe(Date.UTC(2026, 9, 20, 19, 1, 2, 500))
    expect(postgresTime("2026-10-20 19:01:02-07")).toBe(Date.UTC(2026, 9, 21, 2, 1, 2))
    expect(postgresTime("2026-13-01 19:01:02+00")).toBeUndefined()
    expect(postgresTime("")).toBeUndefined()
    expect(postgresTime("yesterday")).toBeUndefined()
  })

  test("a synced message shows Postgres' time; a question not sent yet, when it was asked here", async () => {
    const { api, device } = await openApi()
    const tab = await openOn(api, device)
    await answered(tab, api, "hello", "Hi")
    const [question, answer] = tab.queries.conversation.toArray
    const before = Date.now()
    expect(timeOf(question!)).toBeLessThanOrEqual(before)
    expect(timeOf(question!)).toBeGreaterThan(before - 60_000)
    expect(timeOf(answer!)).toBeGreaterThanOrEqual(timeOf(question!)!)
    expect(timeOf({ local: 1, at: 1_000, createdAt: "" })).toBe(1_000)
  })
})

// A question, its draft, its delivery and its timing stay in their own conversation (docs/features/chat.md).
describe("drafts and delivery stay in their own conversation", () => {
  test("queued and unsent branch text waits for ownership and access, including cold refusal restoration", async () => {
    const { api, device } = await openOffline()
    api.branches.github.publish("octo", "hello", {
      defaultBranch: "main",
      branches: { main: shaOf("main"), feature: shaOf("feature") }
    })
    const tab = await openOn(api, device)
    const branch = await tab.run(Effect.service(Branch))
    await branch.actions.open("octo", "hello", "feature")
    const conversationId = Option.getOrThrow(await tab.run(tab.store.place.get(PLACE))).conversationId!
    const owners = await tab.run(Effect.service(ConversationOwners))
    await until(() => expect(owners.mine.tanstack.has(conversationId)).toBe(true))
    const queued = await tab.actions.ask("queued private text")
    if (!queued.asked) throw new Error(queued.reason)
    const unsentId = crypto.randomUUID()
    await tab.run(Effect.flatten(keepUnsent(tab.store.unsent, {
      v: 2,
      id: unsentId,
      answerId: crypto.randomUUID(),
      text: "unsent private text",
      queuedAt: Date.now(),
      conversationId
    }, "refused")))
    // A redelivered refusal cannot overwrite the retained record or its original conversation.
    await tab.run(Effect.flatten(keepUnsent(tab.store.unsent, {
      v: 2, id: unsentId, answerId: crypto.randomUUID(), text: "Replacement private text", queuedAt: Date.now(),
      homeConversationId: tab.store.home(),
    }, "conflict")))
    expect(Option.getOrThrow(await tab.run(tab.store.unsent.get(unsentId)))).toMatchObject({
      conversationId, text: "unsent private text", reason: "refused",
    })
    const view = tab.queries.of(conversationId)
    view.conversation.startSyncImmediate()
    view.pinned.startSyncImmediate()
    tab.queries.pinPending.startSyncImmediate()
    const shown = () => view.conversation.toArray.map(({ role, status, text }) => `${role} ${status} ${text}`).sort()
    const expected = ["user queued queued private text", "user unsent unsent private text"]
    await until(() => expect(shown()).toEqual(expected))
    tab.actions.pin(queued.questionId, true)
    await until(() => expect(view.pinned.toArray.map((row) => row.text)).toEqual(["queued private text"]))
    expect(tab.queries.pinPending.toArray.map((row) => row.text)).toEqual(["queued private text"])
    const repos = await tab.run(Effect.service(RepoStore))
    // The query closes in the same change as a denial, while delivery retains both raw rows.
    const auth = await tab.run(Effect.service(AuthStore))
    const denied = await tab.run(
      Effect.andThen(
        replaceRole(repos, { id: "github/octo/hello", role: null, own: false, refused: "forbidden" }),
        Effect.sync(() => ({
          conversation: shown(),
          pinned: view.pinned.toArray,
          pending: tab.queries.pinPending.toArray
        }))
      )
    )
    expect(
      denied,
      JSON.stringify({
        visible: repos.visible.tanstack.get("github/octo/hello")?.show,
        owner: owners.mine.tanstack.get(conversationId)?.owner,
        repo: owners.mine.tanstack.get(conversationId)?.repo,
        home: auth.session.tanstack.get(SESSION)?.homeConversationId === conversationId,
        counts: [denied.conversation.length, denied.pinned.length, denied.pending.length],
        stages: [
          tab.store.opened(conversationId)!.conversation.tanstack.size,
          tab.store.opened(conversationId)!.latest.tanstack.size
        ],
        sources: [tab.store.shownAsking.tanstack.size, tab.store.shownUnsent.tanstack.size]
      })
    ).toEqual({ conversation: [], pinned: [], pending: [] })
    expect(tab.store.asking.tanstack.has(queued.questionId)).toBe(true)
    expect(tab.store.unsent.tanstack.has(unsentId)).toBe(true)
    await tab.run(readRole("octo", "hello"))
    await until(() => expect(shown()).toEqual(expected))
    expect(view.pinned.toArray.map((row) => row.text)).toEqual(["queued private text"])
    // Remove both verified attribution sources. Neither local text source may bypass that missing relation.
    const branchCache = (await tab.run(Effect.service(BranchStore))).conversations
    const cachedRoutes = branchCache.tanstack.toArray.filter((row) => row.conversationId === conversationId).map(
      (row) => row.id
    )
    if (cachedRoutes.length > 0) {
      await tab.run(branchCache.delete(cachedRoutes).pipe(Effect.flatMap((write) => write.persisted)))
    }
    const saved = await tab.run(
      api.github.run(Effect.flatMap(SqlClient.SqlClient, (sql) =>
        sql<
          Record<string, unknown>
        >`DELETE FROM conversation_people WHERE conversation_id = ${conversationId} RETURNING *`))
    )
    await until(() => expect(owners.mine.tanstack.has(conversationId)).toBe(false))
    expect(shown()).toEqual([])
    expect(view.pinned.toArray).toEqual([])
    expect(tab.queries.pinPending.toArray).toEqual([])
    await tab.run(
      api.github.run(
        Effect.flatMap(
          SqlClient.SqlClient,
          (sql) =>
            Arr.isReadonlyArrayNonEmpty(saved) ? sql`INSERT INTO conversation_people ${sql.insert(saved)}` : Effect.void
        )
      )
    )
    await until(() => expect(shown()).toEqual(expected))
    expect(view.pinned.toArray.map((row) => row.text)).toEqual(["queued private text"])
    await tab.run(repos.refuse("github/octo/hello"))
    expect(shown()).toEqual([])
    await tab.close()
    const cold = await openOn(api, failRestore(device, "repo-refusals"))
    await cold.run(show(conversationId))
    await until(() => expect(cold.store.asking.tanstack.has(queued.questionId)).toBe(true))
    await until(() => expect(cold.store.unsent.tanstack.has(unsentId)).toBe(true))
    const coldView = cold.queries.of(conversationId)
    coldView.conversation.startSyncImmediate()
    coldView.pinned.startSyncImmediate()
    cold.queries.pinPending.startSyncImmediate()
    await until(() => expect(cold.store.pinState.pending.tanstack.has(conversationId)).toBe(true))
    expect(coldView.conversation.toArray).toEqual([])
    expect(coldView.pinned.toArray).toEqual([])
    expect(cold.queries.pinPending.toArray).toEqual([])
  }, 90_000)

  /** A tab showing branch `feature` of `octo/hello`, whose conversation it asks in. */
  const onBranch = async (options: TabOptions = {}) => {
    const { api, device } = await openApi()
    api.branches.github.publish("octo", "hello", {
      defaultBranch: "main",
      branches: { main: shaOf("main"), feature: shaOf("feature") }
    })
    const tab = await openOn(api, device, false, options)
    const branch = await tab.run(Effect.service(Branch))
    await branch.actions.open("octo", "hello", "feature")
    const conversationId = Option.getOrThrow(await tab.run(tab.store.place.get(PLACE))).conversationId!
    return { api, device, tab, conversationId }
  }

  test("Retry on an answer asks again and leaves the composer's draft as it is", async () => {
    const { api, device } = await openApi()
    const tab = await openOn(api, device)
    const { answerId } = await answered(tab, api, "original", "answer")
    tab.actions.setDraft("unrelated draft")
    await tab.run(retryAnswer(answerId))
    expect(tab.shown().filter((line) => line.endsWith(" original"))).toHaveLength(2)
    expect(tab.composer()).toMatchObject({ draft: "unrelated draft" })
    expect(Option.getOrThrow(await tab.run(tab.store.drafts.get(HOME_DRAFT))).text).toBe("unrelated draft")
  }, 60_000)

  test("Retry on an answer whose question this device doesn't have does nothing", async () => {
    const { api, device } = await openApi()
    const tab = await openOn(api, device)
    const { answerId, questionId } = await answered(tab, api, "original", "answer")
    tab.actions.setDraft("unrelated draft")
    // Electric has delivered the answer and not (yet) its question (test.faults-by-injection).
    const messages = {
      ...tab.store.messages,
      get: (id: string) => id === questionId ? Effect.succeed(Option.none()) : tab.store.messages.get(id)
    }
    await expect(tab.run(retryAnswer(answerId).pipe(Effect.provideService(ChatStore, { ...tab.store, messages }))))
      .resolves.toBeUndefined()
    expect(tab.shown().filter((line) => line.endsWith(" original"))).toHaveLength(1)
    expect(tab.composer()).toMatchObject({ draft: "unrelated draft" })
  }, 60_000)

  test("Retry on a shared branch's answer leaves its shared prompt alone", async () => {
    const { api, tab, conversationId } = await onBranch()
    const asked = await tab.actions.ask("branch question")
    if (!asked.asked) throw new Error(asked.reason)
    const attached = await tab.run(api.attachFor(asked.questionId))
    expect(await attached.respond("answer")).toEqual({ answered: true, answerId: asked.answerId })
    const opened = tab.store.opened(conversationId)!
    await until(
      async () => expect(Option.getOrThrow(await tab.run(opened.messages.get(asked.answerId))).status).toBe("done"),
      25_000
    )
    await tab.run(show(conversationId, true))
    // Anything written to the shared prompt now fails the retry (test.faults-by-injection).
    const prompt = SharedPrompt.of({ set: () => Effect.die(new Error("the retry changed the shared prompt")) })
    await tab.run(
      setDraft("shared draft").pipe(Effect.provideService(SharedPrompt, SharedPrompt.of({ set: () => Effect.void })))
    )
    await tab.run(retryAnswer(asked.answerId).pipe(Effect.provideService(SharedPrompt, prompt)))
    expect(tab.composer()).toMatchObject({ draft: "shared draft" })
  }, 60_000)

  test.each([undefined, "take me back", "older draft"])(
    "a question taken back after navigation restores its own draft over %s",
    async (kept) => {
      const { api, device } = await openOffline()
      let entered!: () => void
      let release!: () => void
      const deleting = new Promise<void>((resolve) => {
        entered = resolve
      })
      const held = new Promise<void>((resolve) => {
        release = resolve
      })
      // The outbox's storage holds the delete until the test lets it go (test.faults-by-injection).
      const storage = {
        ...device.outbox.storage,
        delete: async (key: string) => {
          entered()
          await held
          return device.outbox.storage.delete(key)
        }
      }
      const tab = await openOn(api, { ...device, outbox: { ...device.outbox, storage } } as NodeDevice)
      const asked = await tab.actions.ask("take me back")
      if (!asked.asked) throw new Error(asked.reason)
      await until(() => expect(tab.shown()).toEqual(["user queued take me back"]))
      const editing = tab.run(takeBack(asked.questionId))
      try {
        await deleting
        await tab.run(show("another-conversation"))
        await tab.actions.setDraft("another draft")
        if (kept !== undefined) {
          await tab.run(
            tab.store.drafts.insert({ id: HOME_DRAFT, text: kept, generation: "earlier" })
          )
        }
      } finally {
        release()
      }
      expect(await editing).toBe("edited")
      expect(tab.composer()).toMatchObject({ draft: "another draft" })
      expect(Option.getOrThrow(await tab.run(tab.store.drafts.get("another-conversation"))).text).toBe("another draft")
      const restored = Option.getOrThrow(await tab.run(tab.store.drafts.get(HOME_DRAFT)))
      expect(restored.text).toBe("take me back")
      // An identical saved draft keeps its generation; a replacement or new draft must not inherit stale identity.
      expect(restored.generation).toBe(kept === "take me back" ? "earlier" : undefined)
      await tab.run(show(null))
      expect(tab.composer()).toMatchObject({ draft: "take me back" })
    },
    60_000
  )

  test("a branch answer's first text is timed in the branch's conversation", async () => {
    const { api, tab } = await onBranch()
    const before = (await tab.run(Metric.value(firstAnswerText))).count
    const asked = await tab.actions.ask("branch timing")
    if (!asked.asked) throw new Error(asked.reason)
    const attached = await tab.run(api.attachFor(asked.questionId))
    expect(await attached.respond("first text")).toEqual({ answered: true, answerId: asked.answerId })
    await until(async () => expect((await tab.run(Metric.value(firstAnswerText))).count).toBe(before + 1), 25_000)
  }, 60_000)

  test("a branch answer that settles without text ends its timing, unrecorded", async () => {
    const { api, tab, conversationId } = await onBranch()
    const asked = await tab.actions.ask("branch empty answer")
    if (!asked.asked) throw new Error(asked.reason)
    const before = (await tab.run(Metric.value(firstAnswerText))).count
    const follower = await tab.run(Effect.forkIn(
      timeFirstText(asked.answerId, Date.now(), conversationId),
      tab.store.scope,
      { startImmediately: true }
    ))
    // Admit through the real MCP route first, then exercise a retained failed row that has no text.
    await tab.run(api.attachFor(asked.questionId))
    await tab.run(api.github.run(Effect.flatMap(SqlClient.SqlClient, (sql) =>
      sql`UPDATE messages SET status = 'failed', failure = 'model_error' WHERE id = ${asked.answerId}`)))
    await tab.run(api.bridgeExchange(asked.questionId))
    await expect(tab.run(Fiber.join(follower).pipe(Effect.timeout("15 seconds")))).resolves.toBeUndefined()
    expect((await tab.run(Metric.value(firstAnswerText))).count).toBe(before)
  }, 60_000)

  test(
    "a branch conversation the device can't open while confirming a question keeps the question in the outbox",
    async () => {
      const { api, tab, conversationId } = await onBranch()
      const errors: string[] = []
      const nextDevice = nodeDevice({ agent: api })
      // The outbox's mutation errors, as TanStack DB's executor sees them: `OutboxRetry` is sent again, `OutboxDefect` never.
      const host = {
        ...nextDevice,
        outbox: {
          ...nextDevice.outbox,
          start: (config: Parameters<typeof nextDevice.outbox.start>[0]) =>
            nextDevice.outbox.start({
              ...config,
              mutationFns: {
                ...config.mutationFns,
                ask: async (params) => {
                  try {
                    return await config.mutationFns.ask!(params)
                  } catch (error) {
                    errors.push((error as Error).name)
                    throw error
                  }
                }
              }
            })
        }
      }
      const views = await tab.run(Effect.service(ViewsStore))
      let unavailable = true
      // The device can't open the branch's views collection while the question is confirmed (test.faults-by-injection).
      const context = await tab.run(
        Layer.build(
          ChatStore.layer(chatConfig(api.origin, quick as never), host).pipe(
            Layer.provide(ChatWrites.layer(host)),
            // The page's own requests, as the tab's reach ChatApi.
            Layer.provide(Layer.provide(FetchHttpClient.layer, Layer.succeed(FetchHttpClient.Fetch, api.fetch))),
          )
        ).pipe(
          Effect.provideService(ViewsStore, {
            ...views,
            forConversation: (id) =>
              unavailable
                ? Effect.die(new Error("collection unavailable")) :
                views.forConversation(id)
          }),
          Scope.provide(tab.store.scope)
        )
      )
      const store = Context.get(context, ChatStore)
      await tab.run(store.place.update(PLACE, (place) => {
        place.conversationId = conversationId
      }))
      const queued = await tab.run(ask("delivery opening fault").pipe(Effect.provideService(ChatStore, store)))
      if (!queued.asked) throw new Error(queued.reason)
      await until(() => expect(errors.length).toBeGreaterThan(0), 20_000)
      expect(errors[0]).toBe("OutboxRetry")
      unavailable = false
      await tab.run(store.outbox.retryNow)
      await until(
        () => expect(store.opened(conversationId)?.messages.tanstack.has(queued.questionId)).toBe(true),
        20_000
      )
      await until(() => expect(store.asking.tanstack.has(queued.questionId)).toBe(false), 20_000)
    },
    60_000
  )

  test("confirming a question in a branch: a defect opening it is Outbox.Retry, logged; interruption stays cancellation", async () => {
    const { api, device } = await openApi()
    const tab = await openOn(api, device)
    const row = {
      id: "queued",
      answerId: "answer",
      text: "question",
      queuedAt: 1,
      v: 2 as const,
      conversationId: "branch"
    }
    const logs: Array<ReturnType<typeof Logger.formatStructured.log>> = []
    const logger = Logger.make((options) => void logs.push(Logger.formatStructured.log(options)))
    const dying = { messages: tab.store.messages, open: () => Effect.die(new Error("branch collection unavailable")) }
    await expect(tab.run(
      Effect.result(confirmDelivery(row, dying, "1 second")).pipe(
        Effect.provideService(Logger.CurrentLoggers, new Set([logger]))
      )
    )).resolves.toMatchObject({ _tag: "Failure", failure: { _tag: "Retry" } })
    expect(logs).toMatchObject([{
      message: "chat branch delivery waiting",
      annotations: { feature: "chat", reason: "branch_open" }
    }])
    const interrupted = await tab.run(
      Effect.exit(confirmDelivery(row, { ...dying, open: () => Effect.interrupt }, "1 second"))
    )
    expect(Exit.hasInterrupts(interrupted)).toBe(true)
  })
})

test("an older durable draft receipt never marks a newer composer value saved", async () => {
  const { api, device } = await openApi()
  let armed = false
  let entered!: () => void
  let release!: () => void
  const saving = new Promise<void>((resolve) => { entered = resolve })
  const held = new Promise<void>((resolve) => { release = resolve })
  const host = {
    ...device,
    persistence: {
      ...device.persistence,
      open: async () => {
        const database = await device.persistence.open()
        return { ...database, execute: async <T>(sql: string, params?: ReadonlyArray<unknown>) => {
          if (armed && /INSERT INTO/i.test(sql)) {
            armed = false
            entered()
            await held
          }
          return database.execute<T>(sql, params)
        } }
      },
    },
  } as NodeDevice
  const tab = await openOn(api, host)
  await tab.run(tab.store.drafts.restored)
  armed = true
  await tab.run(setDraft("Earlier draft"))
  try {
    await saving
    const revision = await tab.run(Ref.get(tab.store.draftRevision))
    // A collection source can change the composer while this tab's actual SQLite receipt is held.
    // It does not issue a second local draft write or advance that write's revision.
    await tab.run(tab.store.composer.update("composer", (row) => {
      row.draft = "Newer composer value"
      row.generation = "newer-source"
      row.saved = false
    }))
    expect(await tab.run(Ref.get(tab.store.draftRevision))).toBe(revision)
    release()
    await until(() => expect(tab.store.draftWrites.has(HOME_DRAFT)).toBe(false))
    await until(() => expect(device.storedRows("chat-drafts")).toMatchObject([{ text: "Earlier draft" }]))
    expect(tab.composer()).toMatchObject({ draft: "Newer composer value", generation: "newer-source", saved: false })
  } finally {
    release()
  }
})
