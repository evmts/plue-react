import { reloadAfter } from "../../test/reloadTiming"
import { browserSession } from "../../test/browserSession"
import { CONNECTION } from "./schema"
import { outboxPrincipal } from "../../device/identity.vibe"
import { Outbox } from "@smthrs/effect-tanstack-db"
import { WebLock } from "@smthrs/platform-browser"
import { Context, Deferred, Effect, Exit, Fiber, ManagedRuntime, Metric, Option, Ref, Scope, Stream } from "effect"
import { SqlClient } from "effect/sql"
import { afterEach, describe, expect, test, vi } from "vitest"
import { read as readTelemetry } from "../../test/otlp"
import { TabRequests } from "../../flows/requests.vibe"
import {
  CHATAPI_ORIGIN,
  type ChatApiOptions,
  type NodeDevice,
  failingWorker,
  idleWorker,
  member,
  nodeDevice,
  openFaultyApp,
  openFaultyTab,
  openTab,
  openTestApp,
  openTestApi,
  type TabOptions,
  TestChatApi,
} from "../../test/chatApi"
import { EngineFaults, type QuestionFault, QuestionFaults, ShardFaults } from "../../test/faults"
import { Chat } from "./chat"
import { DEVICE_ADOPTED_EVENT } from "../auth/contract"
import { bindConnectivity } from "./connectivity"
import { COULDNT_ANSWER, MAX_QUESTION_LENGTH } from "./contract"
import { askFailures, composerOpens, connectionDrops, firstAnswerText, historyLoads, questionsAsked, syncRetries, unsentActions } from "./metrics"
import { revisionOf } from "../timeline/identity"
import { followNotice } from "../timeline/notice.vibe"
import { AttentionStore } from "../attention/store.vibe"
import { chatShortcuts } from "./shortcuts"
import { ChatStore } from "./store"
import { Status } from "../status/status.vibe"
import { ConversationOwners } from "../conversations/owners"
import { AuthStore, SESSION } from "../auth/store.vibe"
import { replaceRole, RepoStore } from "../repo/store.vibe"
import { PLACE } from "./schema"
import { SharedPrompt } from "./sharedPrompt"
import { ask as askAction } from "./actions"

// Chat's state machine, driven as React drives it: through the chat layer's plain actions, reading its live queries,
// with no React. It runs on the browser's own layer (`appLayer`) over a Node device (src/test/chatApi.ts
// `nodeDevice`: SQLite and the outbox as TanStack DB's browser packages run them), against ChatApi's real handler over
// the compose Postgres and Electric, signed in as a Member. The tests that project replies seed them in Postgres.
// Happy paths use the real ChatApi client and Electric shape source. Unhappy paths inject faulty services.

const runtimes: Array<{ dispose: () => Promise<void> }> = []
afterEach(async () => {
  // Tabs first: they reach Postgres through the ChatApi that closes with the first runtime.
  for (const runtime of runtimes.splice(0).reverse()) await runtime.dispose()
})

const tabOn = async <R, E>(runtime: ManagedRuntime.ManagedRuntime<R | Chat | ChatStore, E>, ready = true) => {
  runtimes.push(runtime)
  const { queries, actions } = await runtime.runPromise(Effect.service(Chat))
  const store = await runtime.runPromise(Effect.service(ChatStore))
  if (ready) await runtime.runPromise(store.messages.whole)
  // What React's live queries start on first render, without waiting for the network: they read the device.
  for (const query of [store.shown, store.queued, store.composerState, store.connectionState, store.historyState]) {
    query.tanstack.startSyncImmediate()
  }
  return {
    queries,
    actions,
    store,
    runtime,
    /** The conversation as a person reads it: role, status and text. */
    shown: () => queries.conversation.toArray.map(({ role, status, text }) => `${role} ${status} ${text}`),
    ids: () => queries.conversation.toArray.map(({ id }) => id),
    composer: () => queries.composer.toArray[0],
    connection: () => queries.connection.toArray[0],
    queued: () => queries.queued.toArray.length,
    history: () => queries.history.toArray[0],
    synced: (id: string) => store.messages.tanstack.has(id),
    count: (metric: Metric.Metric<number, Metric.CounterState<number>>) => runtime.runSync(Metric.value(metric)).count,
    close: () => runtime.dispose(),
  }
}

const openChat = async (options: TabOptions = {}, chatApi: ChatApiOptions = {}) => {
  const runtime = openTestApp(options, chatApi)
  const tab = await tabOn(runtime)
  const api = await runtime.runPromise(Effect.service(TestChatApi))
  return { ...tab, api, onApi: <A>(effect: Effect.Effect<A>) => runtime.runPromise(effect) }
}

/** A backend fixture must not leave an unused browser app syncing beside the actual test devices. */
const openApi = async () => {
  const runtime = openTestApi()
  runtimes.push(runtime)
  const api = await runtime.runPromise(Effect.service(TestChatApi))
  return { runtime, api, onApi: <A>(effect: Effect.Effect<A>) => runtime.runPromise(effect) }
}

test("a backend-only fixture opens no browser app or telemetry exporter", async () => {
  const { runtime, api } = await openApi()
  const context = await runtime.runPromise(Effect.context())
  expect(Option.isNone(Context.getOption(context, Chat))).toBe(true)
  expect((await api.fetch(`${api.origin}/api/auth/session`)).status).toBe(200)
  expect(api.telemetry).toEqual([])
})

/** The faulty ChatApi client and shard reads' switches on a tab's runtime. */
const switches = async <R, E>(
  runtime: ManagedRuntime.ManagedRuntime<R | QuestionFaults | ShardFaults | EngineFaults, E>,
) => {
  const questions = await runtime.runPromise(Effect.service(QuestionFaults))
  const shards = await runtime.runPromise(Effect.service(ShardFaults))
  const engine = await runtime.runPromise(Effect.service(EngineFaults))
  return {
    /** Throws a switch of this tab's engine. */
    engine: (fault: (switches: EngineFaults["Service"]) => Effect.Effect<void>) => runtime.runSync(fault(engine)),
    failNext: (fault: QuestionFault) => runtime.runSync(questions.failNext(fault)),
    /** Every question the client was given, in order, sent or not. */
    sentQuestions: () => runtime.runSync(questions.asked),
    /** Throws a switch of the tab's reads of messages shards. */
    shards: (fault: (switches: ShardFaults["Service"]) => Effect.Effect<void>) => runtime.runSync(fault(shards)),
  }
}

/** A faulty tab, with its switches. */
const withSwitches = async <T extends { readonly runtime: ManagedRuntime.ManagedRuntime<any, any> }>(tab: T) => ({
  ...tab,
  ...(await switches(tab.runtime)),
})

/** A tab with the faulty ChatApi client and shard reads, and their switches. */
const openFaulty = async (options: TabOptions = {}) => {
  const runtime = openFaultyApp(options)
  const tab = await tabOn(runtime, options.shardFaults === undefined && options.shardFailures === undefined)
  const api = await runtime.runPromise(Effect.service(TestChatApi))
  return { ...tab, api, onApi: <A>(effect: Effect.Effect<A>) => runtime.runPromise(effect), ...(await switches(runtime)) }
}

const asked = (result: Awaited<ReturnType<Awaited<ReturnType<typeof openChat>>["actions"]["ask"]>>) => {
  if (!result.asked) throw new Error(`the question was refused: ${result.reason}`)
  return result
}

// Assertions wait for real device/engine and Electric receipts, including reconnects under full-suite load.
const until = (assertion: () => void | Promise<void>, timeout = 15_000) =>
  vi.waitFor(assertion, { timeout, interval: 20 })

/** Budget for confirmed writes or sync on a loaded machine. */
const syncWithin = 15_000

// A quick deadline and shard follow, so an outage shows in a test's time.
const quick: TabOptions = {
  unreachableAfter: "300 millis",
  confirmWithin: "1 second",
  shard: { follow: "20 millis", within: "2 seconds" },
}

const recordReply = (
  tab: Awaited<ReturnType<typeof openChat>>,
  answerId: string,
  text: string,
  failure: "abandoned" | null = null,
) =>
  until(async () => {
    const recorded = await tab.onApi(tab.api.github.run(Effect.flatMap(SqlClient.SqlClient, (sql) =>
      sql<{ readonly questionId: string }>`UPDATE messages SET text = ${text}, status = ${failure === null ? "done" : "failed"},
          failure = ${failure}, updated_at = clock_timestamp()
          WHERE id = ${answerId} AND role = 'assistant'
          RETURNING question_id AS "questionId"`)))
    expect(recorded).toHaveLength(1)
    // Written straight to Postgres, so bridged as ChatApi bridges an answer it records.
    await tab.onApi(tab.api.bridgeExchange(recorded[0]!.questionId))
  })

describe("asking", () => {
  test("shows the question at once at the end of the conversation, clears the draft, and Postgres stores it once", async () => {
    const tab = await openChat()
    tab.actions.setDraft("  hello  ")
    const { questionId, answerId } = asked((await tab.actions.ask("  hello  ")))
    expect(tab.shown()).toEqual(["user queued hello"])
    expect(tab.composer()?.draft).toBe("")
    expect(tab.count(Metric.withAttributes(questionsAsked, { queued: "false" }))).toBe(1)
    // Once Postgres has it, only the synced rows show: the question and its answer, streaming.
    await until(() => expect(tab.shown()).toEqual(["user done hello", "assistant streaming "]))
    expect(tab.ids()).toEqual([questionId, answerId])
    expect(await tab.onApi(tab.api.rows)).toMatchObject([
      { id: questionId, text: "hello" },
      { id: answerId, text: "" },
    ])
    expect(tab.queued()).toBe(0)
  })

  test("a question is delivered with no client flow engine", async () => {
    const { api } = await openApi()
    const tab = await tabOn(openTab(api, { host: nodeDevice({ engineWorker: idleWorker }) }))
    const { questionId, answerId } = asked(await tab.actions.ask("A question for my attached agent"))
    await until(() => {
      expect(tab.synced(questionId)).toBe(true)
      expect(tab.store.asking.tanstack.has(questionId)).toBe(false)
      expect(tab.ids()).toEqual([questionId, answerId])
    })
    expect(api.flowModelRequests("A question for my attached agent")).toBe(0)
  })

  test("Retry keeps a failed historical answer and asks the original question under new ids", async () => {
    const tab = await openChat()
    const first = asked(await tab.actions.ask("hello"))
    await recordReply(tab, first.answerId, "", "abandoned")
    await until(() => expect(tab.shown()).toEqual(["user done hello", `assistant failed ${COULDNT_ANSWER}`]))
    await tab.actions.retryAnswer(first.answerId)
    await until(() => expect(tab.shown()).toHaveLength(4))
    const rows = await tab.onApi(tab.api.rows)
    expect(rows.filter(({ text }) => text === "hello")).toHaveLength(2)
    expect(new Set(rows.map(({ id }) => id)).size).toBe(4)
    expect(tab.ids().slice(0, 2)).toEqual([first.questionId, first.answerId])
  })

  test("first answer text is recorded when the attached answer arrives", async () => {
    const tab = await openChat()
    const question = asked(await tab.actions.ask("hello"))
    await until(() => expect(tab.synced(question.answerId)).toBe(true))
    expect(tab.runtime.runSync(Metric.value(firstAnswerText)).count).toBe(0)
    await recordReply(tab, question.answerId, "Hello.")
    await until(() => {
      expect(tab.shown()).toEqual(["user done hello", "assistant done Hello."])
      expect(tab.runtime.runSync(Metric.value(firstAnswerText)).count).toBe(1)
    })
  })

  test("the composer always sends: questions asked while an answer streams reach Postgres in the order asked", async () => {
    const tab = await openChat()
    asked((await tab.actions.ask("one")))
    asked((await tab.actions.ask("two")))
    asked((await tab.actions.ask("three")))
    expect(tab.shown()).toEqual(["user queued one", "user queued two", "user queued three"])
    await until(async () =>
      expect((await tab.onApi(tab.api.rows)).map(({ text }) => text)).toEqual(["one", "", "two", "", "three", ""]),
    )
    await until(() => expect(tab.shown().filter((line) => line.startsWith("user"))).toEqual(["user done one", "user done two", "user done three"]))
  })

  test("orders the conversation by Postgres position, across devices", async () => {
    const a = await openChat()
    const first = asked((await a.actions.ask("one")))
    await until(() => expect(a.synced(first.answerId)).toBe(true))
    await a.onApi(a.api.askElsewhere("two"))
    const third = asked((await a.actions.ask("three")))
    await until(() => expect(a.synced(third.answerId)).toBe(true))
    const b = await tabOn(openTab(a.api))
    const expected = ["user done one", "assistant streaming ", "user done two", "assistant streaming ", "user done three", "assistant streaming "]
    await until(() => expect(a.shown()).toEqual(expected))
    await until(() => expect(b.shown()).toEqual(expected))
  })

  test("another device sees the question once Postgres has it, never queued", async () => {
    const a = await openChat()
    const b = await tabOn(openTab(a.api))
    asked((await a.actions.ask("hello")))
    await until(() => expect(b.shown()).toEqual(["user done hello", "assistant streaming "]))
    expect(b.queued()).toBe(0)
  })
})

// The data gate (decision 0110; the coordinator's ruling 3): the home conversation shows only while ConversationOwners
// attributes it to this person (their my-conversations row, which asking writes) and its repository may show.
describe("the home conversation through the data gate", () => {
  // Ruling 3a (decision 0110): the home conversation is the person's own, named by the session answer. It shows by that
  // id alone, with no my-conversations row and no repository's say; a device whose session names no home shows none of it.
  test("shows by the session's home id alone: with no my-conversations row, under its repository's refusal, and never without the id", async () => {
    const a = await openChat()
    asked((await a.actions.ask("private question")))
    await until(() => expect(a.shown()).toContain("user done private question"))
    const conversationId = a.store.messages.tanstack.toArray.find((row) => row.conversationId !== undefined)!.conversationId!
    const auth = await a.runtime.runPromise(Effect.service(AuthStore))
    const status = (await a.runtime.runPromise(Effect.service(Status))).queries.of(null)
    status.statuses.startSyncImmediate()
    status.latest.startSyncImmediate()
    expect(auth.session.tanstack.get(SESSION)?.homeConversationId).toBe(conversationId)
    // The asker's my-conversations row goes: the conversation still shows, as theirs.
    await a.onApi(a.api.github.run(Effect.flatMap(SqlClient.SqlClient, (sql) =>
      sql`DELETE FROM conversation_people WHERE conversation_id = ${conversationId}`)))
    const owners = await a.runtime.runPromise(Effect.service(ConversationOwners))
    await until(() => expect(owners.mine.tanstack.has(conversationId)).toBe(false))
    expect(a.shown()).toContain("user done private question")
    // The home repository refusing this person hides nothing of their own conversation.
    const repos = await a.runtime.runPromise(Effect.service(RepoStore))
    const shownUnderRefusal = await a.runtime.runPromise(Effect.andThen(
      replaceRole(repos, { id: "github/smithersai/smithers", role: null, own: false, refused: "forbidden" }),
      Effect.sync(() => a.shown()),
    ))
    expect(shownUnderRefusal).toContain("user done private question")
    // A session that names no home: the conversation is unattributed, and hides in the same change.
    const unnamed = await a.runtime.runPromise(Effect.andThen(
      Effect.orDie(auth.session.update(SESSION, (row) => void delete row.homeConversationId)),
      Effect.sync(() => ({ messages: a.shown(), statuses: status.statuses.toArray, latest: status.latest.toArray })),
    ))
    expect(unnamed.messages.filter((line) => line.includes("private question"))).toEqual([])
    expect(unnamed.statuses).toEqual([])
    expect(unnamed.latest).toEqual([])
    expect(a.store.messages.tanstack.toArray.some((row) => row.text === "private question")).toBe(true)
  })
})

describe("refused callers", () => {
  test.each([
    ["signed out", null, 401],
    ["a Guest", { ...member, role: "guest" as const }, 403],
  ] as const)("asking %s stays on the device, Not sent, and is never sent again", async (_, actor, status) => {
    const tab = await openChat({}, { actor })
    // This case exercises the server's refusal. Before the outbox takes leadership, asking instead exercises the
    // separately tested not-admitted path and never reaches the server (observable under coverage instrumentation).
    await until(async () => {
      const state = Option.getOrThrow(await tab.runtime.runPromise(Stream.runHead(tab.store.outbox.status)))
      expect(state.leader).toBe(true)
    })
    const { questionId } = asked((await tab.actions.ask("hello")))
    await until(() => expect(tab.store.unsent.tanstack.get(questionId)?.reason).toBe("refused"))
    expect(tab.shown()).toEqual([])
    expect(tab.store.unsent.tanstack.get(questionId)?.reason).toBe("refused")
    expect(tab.count(Metric.withAttributes(askFailures, { reason: "refused" }))).toBe(1)
    expect(tab.queued()).toBe(0)
    expect(await tab.onApi(tab.api.rows)).toEqual([])
    expect(tab.api.questionStatuses()).toEqual([status])
  })
})

describe("asking refuses", () => {
  test("a blank question or one over the limit, and keeps the draft", async () => {
    const tab = await openChat()
    tab.actions.setDraft("   ")
    expect((await tab.actions.ask("   "))).toEqual({ asked: false, reason: "empty" })
    expect((await tab.actions.ask("x".repeat(MAX_QUESTION_LENGTH + 1)))).toEqual({ asked: false, reason: "too_long" })
    expect(tab.composer()?.draft).toBe("   ")
    expect(tab.shown()).toEqual([])
  })

  test("nothing at the limit, and asks the trimmed text", async () => {
    const tab = await openChat()
    const text = "x".repeat(MAX_QUESTION_LENGTH)
    const { questionId } = asked((await tab.actions.ask(` ${text} `)))
    await until(async () => expect((await tab.onApi(tab.api.rows)).find(({ id }) => id === questionId)?.text).toBe(text))
  })
})

describe("sending", () => {
  // Each fault fails the first send; the outbox sends it again (at once, on Retry), with the same ids, and Postgres
  // keeps one question.
  test.each<QuestionFault>(["unreachable", "refused", "invalid_response", "timeout", "duplicate"])(
    "a send that fails as %s is sent again with the same ids, and Postgres stores the question once",
    async (fault) => {
      const tab = await openFaulty(quick)
      tab.failNext(fault)
      const { questionId, answerId } = asked((await tab.actions.ask("hello")))
      await until(() => expect(tab.sentQuestions()).toHaveLength(1))
      // Retry follows the failed send's completion, not its launch. Faults that reach ChatApi await its real reply.
      if (fault !== "duplicate") {
        await until(() => expect(tab.count(Metric.withAttributes(Outbox.attempts, { name: "ask", outcome: "retry" }))).toBeGreaterThanOrEqual(1))
      }
      tab.actions.retry()
      await until(() => expect(tab.shown()).toEqual(["user done hello", "assistant streaming "]))
      const sent = tab.sentQuestions()
      expect(new Set(sent.map(({ id, answerId: answer }) => `${id} ${answer}`))).toEqual(new Set([`${questionId} ${answerId}`]))
      expect((await tab.onApi(tab.api.rows)).filter(({ id }) => id === questionId)).toHaveLength(1)
      expect(tab.count(Metric.withAttributes(syncRetries, { via: "button" }))).toBe(1)
    },
  )

  test("a resend of a question the device already has settles at once, and Postgres keeps one", async () => {
    const tab = await openFaulty(quick)
    tab.failNext("timeout")
    const { questionId } = asked((await tab.actions.ask("hello")))
    // ChatApi stored it and Electric delivered it, but the send failed: the outbox still holds it.
    await until(() => expect(tab.synced(questionId)).toBe(true))
    expect(tab.store.asking.tanstack.has(questionId)).toBe(true)
    tab.actions.retry()
    await until(() => expect(tab.store.asking.tanstack.has(questionId)).toBe(false))
    expect(tab.sentQuestions()).toHaveLength(2)
    expect((await tab.onApi(tab.api.rows)).filter(({ id }) => id === questionId)).toHaveLength(1)
  })

  test.each([
    ["bad_request", "refused"],
    ["conflict", "conflict"],
    ["too_large", "too_large"],
  ] as const)("a send refused as %s stays on the device as unsent (%s); Postgres never has it", async (fault, reason) => {
    const tab = await openFaulty(quick)
    tab.failNext(fault)
    const { questionId } = asked((await tab.actions.ask("hello")))
    await until(() => expect(tab.shown().at(-1)).toBe("user unsent hello"))
    expect(tab.queries.conversation.toArray.at(-1)).toMatchObject({ id: questionId, sendAgain: false })
    expect(tab.store.unsent.tanstack.get(questionId)?.reason).toBe(reason)
    expect(tab.count(Metric.withAttributes(askFailures, { reason }))).toBe(1)
    expect(tab.queued()).toBe(0)
    const rows = await tab.onApi(tab.api.rows)
    expect(rows.filter(({ id, text }) => id === questionId && text === "hello")).toHaveLength(0)
  })

  test("Edit moves an unsent question's text to the open composer and removes it; Discard removes it", async () => {
    const tab = await openFaulty(quick)
    tab.failNext("bad_request")
    const first = asked((await tab.actions.ask("first")))
    await until(() => expect(tab.shown()).toEqual(["user unsent first"]))
    await tab.actions.editUnsent(first.questionId)
    expect(tab.composer()).toMatchObject({ open: true, draft: "first" })
    await until(() => expect(tab.shown()).toEqual([]))
    // A conflict: Postgres holds another question under this one's id, which shows as it is, beside this one, unsent.
    tab.failNext("conflict")
    const second = asked((await tab.actions.ask("second")))
    await until(() => expect(tab.shown()).toEqual(["user done another question", "assistant streaming ", "user unsent second"]))
    tab.actions.discardUnsent(second.questionId)
    await until(() => expect(tab.shown()).toEqual(["user done another question", "assistant streaming "]))
    // Gone already: nothing more happens.
    tab.actions.discardUnsent(second.questionId)
    tab.actions.editUnsent(second.questionId)
    tab.actions.resendUnsent(second.questionId)
    expect(tab.count(Metric.withAttributes(unsentActions, { action: "edit" }))).toBe(1)
    expect(tab.count(Metric.withAttributes(unsentActions, { action: "discard" }))).toBe(1)
  })

  test("a device store in memory whose shard never answers still sends the question again in time", async () => {
    // The device store couldn't open, and the shard never answers a read: the wait for the question counts from the
    // send, and waits for it as long at most.
    const { api } = await openApi()
    const device = nodeDevice({ agent: api })
    const memory = { ...device, persistence: { ...device.persistence, open: () => Promise.reject(new Error("no OPFS")) } }
    const tab = await tabOn(
      openFaultyTab(api, { ...quick, host: memory, confirmWithin: "200 millis", shardFaults: (faults) => faults.down() }), false,
    ).then(withSwitches)
    asked((await tab.actions.ask("hello")))
    await until(() => expect(tab.sentQuestions().length).toBeGreaterThanOrEqual(1))
    tab.actions.retry()
    await until(() => expect(tab.sentQuestions().length).toBeGreaterThanOrEqual(2))
  })

  test("a question the shard doesn't deliver in time is sent again, and shows once the shard delivers it", async () => {
    const tab = await openFaulty({ ...quick, confirmWithin: "200 millis" })
    await until(() => expect(tab.connection()?.status).toBe("up"))
    tab.shards((shards) => shards.stall())
    const { questionId } = asked((await tab.actions.ask("hello")))
    await until(() => expect(tab.sentQuestions().length).toBeGreaterThanOrEqual(1))
    tab.actions.retry()
    await until(() => expect(tab.sentQuestions().length).toBeGreaterThanOrEqual(2))
    expect(tab.shown()).toEqual(["user queued hello"])
    tab.shards((shards) => shards.heal)
    tab.actions.retry()
    await until(() => expect(tab.shown()).toEqual(["user done hello", "assistant streaming "]))
    expect((await tab.onApi(tab.api.rows)).filter(({ id }) => id === questionId)).toHaveLength(1)
  })
})

describe("admission", () => {
  // The outbox's storage behind a switch: a write it refuses is a question the outbox couldn't take.
  const refusingDevice = () => {
    const device = nodeDevice()
    const real = device.outbox.storage
    const refusing = { now: false }
    const storage: Outbox.Options<never>["storage"] = {
      withLock: (name, action) => real.withLock(name, action),
      get: (key) => real.get(key),
      keys: () => real.keys(),
      delete: (key) => real.delete(key),
      clear: () => real.clear(),
      setMany: (rows) => refusing.now ? Promise.reject(new Error("quota")) : real.setMany(rows),
      set: (key, value) => (refusing.now ? Promise.reject(new Error("quota")) : real.set(key, value)),
    }
    return { device: { ...device, outbox: { ...device.outbox, storage } }, refusing }
  }

  test("a question the outbox can't store stays unsent, and Retry sends it once the outbox can", async () => {
    const { device, refusing } = refusingDevice()
    const tab = await openChat({ host: device })
    refusing.now = true
    const { questionId } = asked((await tab.actions.ask("hello")))
    await until(() => expect(tab.shown()).toEqual(["user unsent hello"]))
    expect(tab.queries.conversation.toArray[0]).toMatchObject({ sendAgain: true })
    expect(tab.count(Metric.withAttributes(askFailures, { reason: "not_admitted" }))).toBe(1)
    await tab.actions.resendUnsent(questionId)
    expect(tab.store.unsent.tanstack.get(questionId)).toMatchObject({ text: "hello", reason: "not_admitted" })
    expect(tab.queries.conversation.toArray).toHaveLength(1)
    refusing.now = false
    await tab.actions.resendUnsent(questionId)
    await until(() => expect(tab.shown()).toEqual(["user done hello", "assistant streaming "]))
    expect(tab.count(Metric.withAttributes(unsentActions, { action: "retry" }))).toBe(1)
    await tab.close() // Flush the real exporter.
    // The storage failing is a failure: one Warn line by its code, never the storage's message or the question.
    expect(readTelemetry(tab.api.telemetry).log("question not admitted")).toHaveLength(2)
    for (const record of readTelemetry(tab.api.telemetry).log("question not admitted")) expect(record).toEqual(expect.objectContaining({
        severity: "Warn",
        attributes: expect.objectContaining({ feature: "chat", questionId, reason: "storage", outcome: "failed", errorCode: "NotAdmitted" }),
      }))
    expect(JSON.stringify(readTelemetry(tab.api.telemetry).log("question not admitted"))).not.toMatch(/quota|hello/)
  })

  test("Retry preserves a form's values and source when device storage refuses its first submission", async () => {
    const { device, refusing } = refusingDevice()
    const tab = await openChat({ host: device })
    const viewId = crypto.randomUUID()
    const added = await tab.api.fetch(`${CHATAPI_ORIGIN}/api/views`, {
      method: "POST",
      body: JSON.stringify({ id: viewId, template: "form", props: {
        title: "Which repository?", submitLabel: "Clone",
        schema: { type: "object", properties: { url: { type: "string" } }, required: ["url"] },
      } }),
    })
    expect(added.status).toBe(202)
    tab.actions.setDraft("Keep this draft")
    const source = { viewId, event: "submit" }
    const data = { url: "https://github.com/acme/widgets" }
    refusing.now = true
    const { questionId } = asked((await tab.actions.askFromView("Clone", { source, data })))
    expect(tab.composer()?.draft).toBe("Keep this draft")
    await until(() => expect(tab.store.unsent.tanstack.get(questionId)).toMatchObject({
      text: "Clone", source, data, reason: "not_admitted",
    }))
    refusing.now = false
    tab.actions.resendUnsent(questionId)
    await until(() => expect(tab.store.messages.tanstack.get(questionId)).toMatchObject({ text: "Clone" }))
    const saved = await tab.onApi(tab.api.github.run(Effect.flatMap(SqlClient.SqlClient, (sql) =>
      sql`SELECT source, data FROM messages WHERE id = ${questionId}`)))
    expect(saved).toEqual([{ source, data }])
    expect(tab.store.unsent.tanstack.has(questionId)).toBe(false)
    expect((await tab.onApi(tab.api.rows)).filter((row) => row.id === questionId)).toHaveLength(1)
    expect(tab.composer()?.draft).toBe("Keep this draft")
  })

  test("a tab alone whose browser grants the outbox's lock late still shows its first question queued, never unsent", async () => {
    // A busy browser: the lock manager answers each request 300 ms after it is made.
    const device = nodeDevice()
    const browser = crypto.randomUUID()
    const late = WebLock.make({
      request: (name, options, callback) =>
        Effect.runPromise(
          Effect.andThen(
            Effect.sleep("300 millis"),
            Effect.promise(() => navigator.locks.request(`${browser}/${name}`, options, callback)),
          ),
        ),
    })
    const tab = await openChat({ host: { ...device, lock: late } })
    asked((await tab.actions.ask("hello")))
    expect(tab.shown()).toEqual(["user queued hello"])
    expect(tab.count(Metric.withAttributes(askFailures, { reason: "not_admitted" }))).toBe(0)
  })

  test("a tab that can't take the outbox's lead keeps its question unsent, and Retry keeps it while it still can't", async () => {
    // Another tab holds the outbox's lock and never lets it go, even to a steal.
    const heldElsewhere: Outbox.Lock = { hold: () => Effect.never, tryHold: () => Effect.succeed(Option.none()) }
    const tab = await openChat({ host: nodeDevice({ lock: heldElsewhere }) })
    const { questionId } = asked((await tab.actions.ask("hello")))
    expect(tab.shown()).toEqual(["user unsent hello"])
    tab.actions.resendUnsent(questionId)
    expect(tab.shown()).toEqual(["user unsent hello"])
    expect(tab.count(Metric.withAttributes(askFailures, { reason: "not_admitted" }))).toBe(2)
    await tab.close() // Flush the real exporter.
    // A tab that doesn't lead is a state it leaves by taking the lead: Info, with no failure code.
    const lines = readTelemetry(tab.api.telemetry).log("question not admitted")
    expect(lines.map(({ severity, attributes }) => ({ severity, reason: attributes.reason, errorCode: attributes.errorCode }))).toEqual([
      { severity: "Info", reason: "follower", errorCode: undefined },
      { severity: "Info", reason: "follower", errorCode: undefined },
    ])
  })
})

describe("an unsent question Postgres has", () => {
  test("shows once, as Postgres has it, when its unsent copy outlives the send: a drop the device couldn't store", async () => {
    const tab = await openChat()
    const hello = asked((await tab.actions.ask("hello")))
    await until(() => expect(tab.synced(hello.answerId)).toBe(true))
    // Retry took the question again and dropped its unsent copy, but the device couldn't store the drop (TanStack DB
    // fails a write whose coordinator tab closed mid-write), so the copy came back.
    const copy = { id: hello.questionId, answerId: hello.answerId, text: "hello", queuedAt: 1, reason: "not_admitted" } as const
    await tab.runtime.runPromise(Effect.flatMap(tab.store.unsent.insert(copy), (kept) => kept.persisted))
    expect(tab.shown()).toEqual(["user done hello", "assistant streaming "])
    expect(tab.queries.conversation.toArray.filter(({ id }) => id === hello.questionId)).toHaveLength(1)
  })
})

describe("the device store", () => {
  // One ChatApi for the test; each tab on `device` is a page load of it, and closing one then opening the next is a
  // reload.
  const faultyTabOn = async (api: TestChatApi["Service"], options: TabOptions) => {
    const runtime = openFaultyTab(api, options)
    return { ...(await tabOn(runtime)), ...(await switches(runtime)) }
  }
  // Whether a tab leads the outbox now.
  const leads = async (tab: { readonly store: ChatStore["Service"]; readonly runtime: ManagedRuntime.ManagedRuntime<never, unknown> }) =>
    Option.getOrThrow(await tab.runtime.runPromise(Stream.runHead(tab.store.outbox.status))).leader

  test("a memory-only activation sends its newly queued question", async () => {
    const { api, onApi } = await openApi()
    const device = nodeDevice({ agent: api })
    const host = { ...device, outbox: { ...device.outbox, principal: outboxPrincipal(() => undefined, () => false) } }
    const tab = await tabOn(openTab(api, { ...quick, host }))
    asked((await tab.actions.ask("memory question")))
    await until(async () => expect((await onApi(api.rows)).map(({ text }) => text)).toContain("memory question"), syncWithin)
  })

  test("a question queued as one person is never shown or sent as the next person on the device; the outbox keeps it", async () => {
    // The browser evicted the device store, but not the outbox: Ann's queued question is still in it when Ben's
    // session opens the device. It is sent only as Ann (main.tsx's `principal`, Outbox.Principal).
    const { api, onApi } = await openApi()
    const outboxEntries = new Map<string, string>()
    const device = nodeDevice({ agent: api, outboxEntries })
    const as = (person: string): NodeDevice => ({
      ...device,
      outbox: { ...device.outbox, principal: { now: () => person, ownsUnstamped: () => false } },
    })
    const ann = await faultyTabOn(api, { ...quick, host: as("ann") })
    // Ann's send never gets through before she leaves: its retry, if it comes first, fails too.
    ann.failNext("unreachable")
    asked((await ann.actions.ask("ann's question")))
    await until(() => expect(ann.sentQuestions()).toHaveLength(1))
    ann.failNext("unreachable")
    await ann.close()
    const kept = [...outboxEntries.keys()].filter((key) => key.startsWith("tx:"))
    expect(kept).toHaveLength(1)

    const ben = await tabOn(openTab(api, { ...quick, host: as("ben") }))
    asked((await ben.actions.ask("ben's question")))
    await until(async () => expect((await onApi(api.rows)).map(({ text }) => text)).toContain("ben's question"), syncWithin)
    expect((await onApi(api.rows)).map(({ text }) => text)).not.toContain("ann's question")
    expect(ben.shown().filter((line) => line.includes("ann's question"))).toEqual([])
    // Ben's own write leaves the outbox once Postgres has it; Ann's stays.
    await until(() => expect([...outboxEntries.keys()].filter((key) => key.startsWith("tx:"))).toEqual(kept), syncWithin)
    expect((await onApi(api.rows)).map(({ text }) => text)).not.toContain("ann's question")
  })

  test("a question asked in a tab that doesn't lead is sent from it at once: it takes the lead, with the other tab open", async () => {
    const { api, onApi } = await openApi()
    const device = nodeDevice({ agent: api })
    const first = await faultyTabOn(api, { ...quick, host: device })
    const second = await tabOn(openTab(api, { ...quick, host: device }))
    await until(async () => expect(await leads(first)).toBe(true))
    first.failNext("unreachable")
    asked((await first.actions.ask("handed over")))
    await until(() => expect(first.sentQuestions()).toHaveLength(1))
    // The second tab asks while the first leads: it takes the lead, then sends what the first stored and its own, in
    // the order asked.
    asked((await second.actions.ask("from the second tab")))
    asked((await second.actions.ask("and again")))
    await until(async () =>
      expect((await onApi(api.rows)).filter(({ text }) => text !== "").map(({ text }) => text)).toEqual([
        "handed over",
        "from the second tab",
        "and again",
      ]), syncWithin)
    expect([await leads(first), await leads(second)]).toEqual([false, true])
    await until(() => expect(second.shown().filter((line) => line.startsWith("user unsent"))).toEqual([]))
  })

  test("the tab that gets focus leads the outbox at once, and the one that led leads again once that tab closes", async () => {
    const { api, onApi } = await openApi()
    const device = nodeDevice({ agent: api })
    const first = await tabOn(openTab(api, { ...quick, host: device }))
    const second = await tabOn(openTab(api, { ...quick, host: device }))
    await until(async () => expect(await leads(first)).toBe(true))
    expect(await leads(second)).toBe(false)
    const focus = new EventTarget()
    await second.runtime.runPromise(Scope.provide(bindConnectivity(focus), await second.runtime.runPromise(Scope.make())))

    // Something in the second tab takes focus, such as its composer: it leads, and what it asks is admitted at once.
    focus.dispatchEvent(new Event("focusin"))
    await until(async () => expect([await leads(first), await leads(second)]).toEqual([false, true]))
    const { questionId } = asked((await second.actions.ask("hello")))
    await until(() => expect(second.shown()[0]).toMatch(/^user (queued|done) hello$/))
    expect(second.store.unsent.tanstack.has(questionId)).toBe(false)
    await until(async () => expect((await onApi(api.rows)).map(({ id }) => id)).toContain(questionId))
    // Focus again changes nothing; the window's own focus counts too.
    focus.dispatchEvent(new Event("focus"))
    expect(await leads(second)).toBe(true)

    // The second tab closes: the first, waiting for the lock again, leads.
    await second.close()
    await until(async () => expect(await leads(first)).toBe(true))
  })

  test("a reload that cannot reach the shard shows nothing of the conversation until ChatApi answers a read, and says so in time", async () => {
    const { api } = await openApi()
    const device = nodeDevice({ agent: api })
    const first = await tabOn(openTab(api, { ...quick, host: device }))
    const { answerId } = asked((await first.actions.ask("hello")))
    await until(() => expect(first.synced(answerId)).toBe(true))
    // Delivered: the outbox no longer holds the question, so the device keeps nothing of it.
    await until(() => expect(first.queued()).toBe(0))
    await until(() => expect(first.store.asking.tanstack.size).toBe(0))
    await first.close()
    // Nothing of the conversation's messages is kept on the device: a reload that cannot read the shard has none to
    // show, has not opened, and the pill says the device is offline in time.
    const second = await tabOn(openFaultyTab(api, { ...quick, host: device, shardFaults: (faults) => faults.down() }), false).then(withSwitches)
    await until(() => expect(second.connection()).toMatchObject({ status: "offline", retry: true }))
    expect(second.history()?.opened).toBe(false)
    expect(second.shown()).toEqual([])
    // The shard answers: the conversation opens with what it holds, and the pill comes back up.
    second.shards((shards) => shards.heal)
    await until(() => expect(second.shown()).toEqual(["user done hello", "assistant streaming "]))
    expect(second.history()?.opened).toBe(true)
    await until(() => expect(second.connection()?.status).toBe("up"))
  })

  test("a question queued on one tab is restored by the next and sent once", async () => {
    const { api, onApi } = await openApi()
    const device = nodeDevice({ agent: api })
    const first = await faultyTabOn(api, { ...quick, host: device })
    first.failNext("unreachable")
    const { questionId } = asked((await first.actions.ask("queued")))
    await until(() => expect(first.sentQuestions()).toHaveLength(1))
    await first.close()
    const second = await tabOn(openTab(api, { ...quick, host: device }))
    await until(() => expect(second.shown()).toEqual(["user done queued", "assistant streaming "]))
    expect((await onApi(api.rows)).filter(({ id }) => id === questionId)).toHaveLength(1)
  })

  test("an unsent question survives a reload", async () => {
    const { api } = await openApi()
    const device = nodeDevice()
    const first = await faultyTabOn(api, { ...quick, host: device })
    first.failNext("bad_request")
    asked((await first.actions.ask("kept")))
    await until(() => expect(first.shown()).toEqual(["user unsent kept"]))
    await until(() => expect(device.stored("chat-unsent")).toBe(1))
    await first.close()
    const second = await tabOn(openTab(api, { ...quick, host: device }))
    await until(() => expect(second.shown()).toEqual(["user unsent kept"]))
  })

  test("an unsent question Edit took back stays gone after a reload", async () => {
    const { api } = await openApi()
    const device = nodeDevice({ agent: api })
    const first = await faultyTabOn(api, { ...quick, host: device })
    first.failNext("conflict")
    const { questionId } = asked((await first.actions.ask("taken")))
    await until(() => expect(first.shown().at(-1)).toBe("user unsent taken"))
    await until(() => expect(device.stored("chat-unsent")).toBe(1))
    first.actions.editUnsent(questionId)
    await until(() => expect(first.shown()).not.toContain("user unsent taken"))
    // Sent again, under a new id.
    const again = asked((await first.actions.ask(first.composer()!.draft)))
    await until(() => expect(first.synced(again.answerId)).toBe(true), syncWithin)
    await until(() => expect(device.stored("chat-unsent")).toBe(0))
    await first.close()
    const second = await tabOn(openTab(api, { ...quick, host: device }))
    await until(() => expect(second.history()?.opened).toBe(true))
    expect(second.shown()).not.toContain("user unsent taken")
  })
})

describe("the connection pill", () => {
  test("hides while online; shows Offline at once on the browser's offline event, with the questions queued", async () => {
    const tab = await openFaulty({ ...quick, answers: false })
    const target = new EventTarget()
    await tab.runtime.runPromise(Scope.provide(bindConnectivity(target), await tab.runtime.runPromise(Scope.make())))
    await until(() => expect(tab.connection()).toMatchObject({ status: "up" }))
    target.dispatchEvent(new Event("offline"))
    expect(tab.connection()).toMatchObject({ status: "offline", retry: false })
    expect(tab.count(Metric.withAttributes(connectionDrops, { reason: "offline" }))).toBe(1)
    tab.failNext("unreachable")
    asked((await tab.actions.ask("one")))
    expect(tab.count(Metric.withAttributes(questionsAsked, { queued: "true" }))).toBe(1)
    expect(tab.queued()).toBe(1)
    // Back online: chat sends at once, and the pill hides once the question reached Postgres.
    target.dispatchEvent(new Event("online"))
    expect(tab.count(Metric.withAttributes(syncRetries, { via: "online" }))).toBe(1)
    await until(() => {
      expect(tab.connection()).toMatchObject({ status: "up" })
      expect(tab.queued()).toBe(0)
    }, syncWithin)
    expect(tab.shown()).toEqual(["user done one", "assistant streaming "])
  })

  test("the device adopted in place sends a waiting question at once, as the browser coming back online does", async () => {
    const tab = await openFaulty({ ...quick, answers: false })
    const target = new EventTarget()
    await tab.runtime.runPromise(Scope.provide(bindConnectivity(target), await tab.runtime.runPromise(Scope.make())))
    await until(() => expect(tab.connection()).toMatchObject({ status: "up" }))
    // A question ChatApi didn't take waits out the outbox's backoff, as one sent as nobody's would.
    tab.failNext("unreachable")
    asked((await tab.actions.ask("one")))
    await until(() => expect(tab.sentQuestions()).toHaveLength(1))
    target.dispatchEvent(new Event(DEVICE_ADOPTED_EVENT))
    expect(tab.count(Metric.withAttributes(syncRetries, { via: "adopted" }))).toBe(1)
    await until(() => expect(tab.queued()).toBe(0))
    expect(tab.shown()).toEqual(["user done one", "assistant streaming "])
  })

  test("opens offline when the browser is offline at boot", async () => {
    const tab = await openChat({ host: nodeDevice({ isOnline: () => false }) })
    expect(tab.connection()).toMatchObject({ status: "offline", retry: false })
  })

  test("an engine worker that fails shows that Smithers can't run here, for good, and counts it", async () => {
    const tab = await openChat({ host: nodeDevice({ engineWorker: failingWorker }) })
    await until(() => expect(tab.connection()).toMatchObject({ status: "stopped", retry: false }))
    expect(tab.count(Metric.withAttributes(connectionDrops, { reason: "engine" }))).toBe(1)
    // Going offline and back changes nothing: only a reload can help.
    tab.actions.retry()
    expect(tab.connection()).toMatchObject({ status: "stopped" })
  })

  test.each(["down", "corrupt"] as const)(
    "shard reads failing (%s) for unreachableAfter show Offline with Retry, and it hides once they succeed",
    async (fault) => {
      const tab = await openFaulty(quick)
      await until(() => expect(tab.connection()?.status).toBe("up"))
      // Failing from the next read on, on the network or with an answer outside the protocol: either can be retried.
      tab.shards((shards) => shards[fault]())
      await until(() => expect(tab.connection()).toMatchObject({ status: "offline", retry: true }))
      expect(tab.count(Metric.withAttributes(connectionDrops, { reason: "unreachable" }))).toBe(1)
      tab.shards((shards) => shards.heal)
      await until(() => expect(tab.connection()?.status).toBe("up"))
      // The shard is followed again.
      await tab.onApi(tab.api.askElsewhere("after the outage"))
      await until(() => expect(tab.shown()).toContain("user done after the outage"))
    },
  )

  test("sends failing for unreachableAfter show Offline with Retry, and Retry sends at once", async () => {
    const tab = await openFaulty(quick)
    await until(() => expect(tab.connection()?.status).toBe("up"))
    tab.failNext("unreachable")
    asked((await tab.actions.ask("hello")))
    await until(() => expect(tab.connection()).toMatchObject({ status: "offline", retry: true }))
    tab.actions.retry()
    await until(() => expect(tab.connection()?.status).toBe("up"))
    expect(tab.shown()).toEqual(["user done hello", "assistant streaming "])
  })

  test("a shard read ChatApi refuses (400) shows Sync failed with Retry, which restarts it; the conversation stays", async () => {
    const tab = await openFaulty(quick)
    // The device is synced and following the shard: a change after this point reaches it with the next read.
    await tab.onApi(tab.api.askElsewhere("before the fault"))
    await until(() => expect(tab.shown()).toContain("user done before the fault"))
    tab.shards((shards) => shards.refuse(400))
    await until(() => expect(tab.connection()).toMatchObject({ status: "failed", retry: true }))
    expect(tab.count(Metric.withAttributes(connectionDrops, { reason: "refused" }))).toBe(1)
    // A refusal that says nothing of who may read it hides nothing: the conversation stays as it was read.
    expect(tab.shown()).toContain("user done before the fault")
    // Stopped: nothing is read again until Retry, so a change meanwhile does not arrive.
    await tab.onApi(tab.api.askElsewhere("while stopped"))
    tab.shards((shards) => shards.heal)
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(tab.shown()).not.toContain("user done while stopped")
    tab.actions.retry()
    await until(() => expect(tab.connection()?.status).toBe("up"))
    // The shard is followed again.
    await until(() => expect(tab.shown()).toContain("user done while stopped"))
    await tab.onApi(tab.api.askElsewhere("after the restart"))
    await until(() => expect(tab.shown()).toContain("user done after the restart"))
  })
})

describe("the window", () => {
  test("shows the most recent messages; Load earlier shows the page before them at once, until the device has no more", async () => {
    const tab = await openChat({ pageSize: 2 })
    for (const text of ["one", "two"]) {
      const { answerId } = asked((await tab.actions.ask(text)))
      await until(() => expect(tab.synced(answerId)).toBe(true))
    }
    await until(() => expect(tab.history()).toMatchObject({ opened: true, earlier: true, limit: 2 }))
    expect(tab.shown()).toEqual(["user done two", "assistant streaming "])
    tab.actions.loadEarlier()
    expect(tab.history()).toMatchObject({ earlier: false, limit: 4 })
    await until(() =>
      expect(tab.shown()).toEqual(["user done one", "assistant streaming ", "user done two", "assistant streaming "]),
    )
    // Nothing earlier: nothing changes.
    tab.actions.loadEarlier()
    expect(tab.history()).toMatchObject({ limit: 4 })
    expect(tab.count(historyLoads)).toBe(1)
  })

  test("a rail selection widens history to its message; missing and already visible selections change nothing", async () => {
    const tab = await openChat({ pageSize: 2 })
    const questions: Array<{ questionId: string; answerId: string }> = []
    for (const text of ["one", "two", "three"]) {
      const question = asked(await tab.actions.ask(text))
      questions.push(question)
      await until(() => expect(tab.synced(question.answerId)).toBe(true))
    }
    await until(() => expect(tab.history()).toMatchObject({ opened: true, earlier: true, limit: 2 }))
    tab.actions.showMessage("missing")
    tab.actions.showMessage(questions[2]!.answerId)
    expect(tab.history()?.limit).toBe(2)
    expect(tab.count(historyLoads)).toBe(0)
    // The rail can still hold an unsent identity when that question has since reached the server.
    tab.actions.showMessage(`unsent:${questions[0]!.questionId}`)
    await until(() => expect(tab.ids()).toContain(questions[0]!.questionId))
    expect(tab.history()).toMatchObject({ earlier: false, limit: 8 })
    expect(tab.count(historyLoads)).toBe(1)
    tab.actions.showMessage(questions[0]!.questionId)
    expect(tab.count(historyLoads)).toBe(1)
  })

  // The rail summarizes what the window shows. Before, a device that opened a long conversation started one
  // `timeline/summarize` run per message it held, in turn, which kept its engine and store busy for minutes and starved
  // its other tabs' sync (docs/work/local-first-conflicts.md, "stale tab").
  test("a device opening a long conversation summarizes only the answers its window shows", async () => {
    const first = await openChat()
    const answered: Array<{ readonly id: string; readonly text: string }> = []
    for (const word of ["one", "two", "three"]) {
      const { answerId } = asked((await first.actions.ask(word)))
      // Longer than a label shows, so the answer needs a model summary (docs/features/timeline.md#cost).
      const text = `Answer ${word}: the release retried twice and kept both recorded attempts.`
      await recordReply(first, answerId, text)
      answered.push({ id: answerId, text })
    }
    await until(() => expect(first.shown().filter(row => row.startsWith("assistant done"))).toHaveLength(3), syncWithin)
    // Another device opens it, its window two messages: the last question and its answer.
    const runtime = openTab(first.api, { pageSize: 2 })
    const second = await tabOn(runtime)
    await until(() => expect(second.shown()).toEqual(["user done three", `assistant done ${answered[2]!.text}`]))
    const requests = await runtime.runPromise(Effect.service(TabRequests))
    const summarized = ({ id, text }: { readonly id: string; readonly text: string }) =>
      Option.isSome(runtime.runSync(requests.doorOf(`timeline-${revisionOf({ id, role: "assistant", text })}`)))
    await until(() => expect(summarized(answered[2]!)).toBe(true), syncWithin)
    expect(answered.map(summarized)).toEqual([false, false, true])
  })
})

describe("the composer", () => {
  test("opens, hides and keeps its draft", async () => {
    const tab = await openChat()
    expect(tab.composer()).toMatchObject({ open: false, draft: "" })
    tab.actions.openComposer("button")
    tab.actions.setDraft("half a thought")
    expect(tab.composer()).toMatchObject({ open: true, draft: "half a thought" })
    tab.actions.closeComposer()
    expect(tab.composer()).toMatchObject({ open: false, draft: "half a thought" })
  })

  test("counts opens by how, and not an open composer opened again", async () => {
    const tab = await openChat()
    tab.actions.openComposer("button")
    tab.actions.openComposer("button")
    expect(tab.count(Metric.withAttributes(composerOpens, { via: "button" }))).toBe(1)
  })

  test("an opening requests focus once, closing cancels it, and reopening requests it again", async () => {
    const tab = await openChat()
    expect(tab.actions.takeComposerFocus()).toBe(false)
    tab.actions.openComposer("button")
    expect(tab.composer()).toMatchObject({ open: true, focusRequested: true })
    expect(tab.actions.takeComposerFocus()).toBe(true)
    expect(tab.composer()).toMatchObject({ open: true, focusRequested: false })
    expect(tab.actions.takeComposerFocus()).toBe(false)
    tab.actions.openComposer("button")
    expect(tab.actions.takeComposerFocus()).toBe(false)
    tab.actions.closeComposer()
    tab.actions.openComposer("shortcut")
    tab.actions.closeComposer()
    expect(tab.actions.takeComposerFocus()).toBe(false)
    tab.actions.openComposer("shortcut")
    expect(tab.actions.takeComposerFocus()).toBe(true)
    expect(tab.actions.takeComposerFocus()).toBe(false)
  })

  test("belongs to one tab", async () => {
    const a = await openChat()
    const b = await tabOn(openTab(a.api))
    a.actions.openComposer("button")
    a.actions.setDraft("mine")
    expect(b.composer()).toMatchObject({ open: false, draft: "" })
  })
})

describe("the page", () => {
  test("a page restored from the back/forward cache reloads; an ordinary pageshow doesn't", async () => {
    const tab = await openChat()
    const target = new EventTarget()
    const scope = await tab.runtime.runPromise(Scope.make())
    await tab.runtime.runPromise(Scope.provide(bindConnectivity(target), scope))
    target.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: false }))
    expect(tab.api.reloads()).toBe(0)
    target.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }))
    expect(tab.api.reloads()).toBe(1)
    expect(tab.api.reloadReasons()).toEqual(["bfcache"])
    await tab.runtime.runPromise(Scope.close(scope, Exit.void))
    target.dispatchEvent(new Event("offline"))
    expect(tab.connection()?.status).toBe("up")
  })

  test("reload asks the page to reload, for a stopped engine", async () => {
    const tab = await openChat()
    tab.actions.reload()
    expect(tab.api.reloads()).toBe(1)
    expect(tab.api.reloadReasons()).toEqual(["engine_stopped"])
  })
})

describe("shortcuts", () => {
  // A keydown as a browser dispatches it. `key` is absent on some, such as Chrome's autofill.
  const keydown = (init: { key?: string; metaKey?: boolean; ctrlKey?: boolean }) =>
    Object.assign(new Event("keydown", { cancelable: true }), { metaKey: false, ctrlKey: false, ...init })

  const bound = async (shared?: SharedPrompt["Service"]) => {
    const tab = await openChat()
    const target = new EventTarget()
    const scope = await tab.runtime.runPromise(Scope.make())
    const binding = Scope.provide(chatShortcuts(target), scope)
    await tab.runtime.runPromise(shared === undefined ? binding : binding.pipe(Effect.provideService(SharedPrompt, shared)))
    // `handled`: the element the key was pressed in already handled it, as the command menu does with Esc.
    const press = (init: Parameters<typeof keydown>[0], handled = false) => {
      const event = keydown(init)
      if (handled) event.preventDefault()
      target.dispatchEvent(event)
      return event.defaultPrevented
    }
    return { ...tab, press, unbind: () => tab.runtime.runPromise(Scope.close(scope, Exit.void)) }
  }

  test("⌘K and Ctrl+K toggle the composer, stopping the browser's own shortcut, and count as the shortcut", async () => {
    const tab = await bound()
    expect(tab.press({ key: "k", metaKey: true })).toBe(true)
    expect(tab.composer()?.open).toBe(true)
    expect(tab.press({ key: "K", ctrlKey: true })).toBe(true)
    expect(tab.composer()?.open).toBe(false)
    tab.press({ key: "k", ctrlKey: true })
    expect(tab.count(Metric.withAttributes(composerOpens, { via: "shortcut" }))).toBe(2)
  })

  test("typing immediately after the shortcut keeps every character before the input mounts", async () => {
    const tab = await bound()
    tab.press({ key: "k", metaKey: true })
    for (const key of "First keystrokes survive") expect(tab.press({ key })).toBe(true)
    expect(tab.composer()?.draft).toBe("First keystrokes survive")
    expect(tab.press({ key: "Backspace" })).toBe(true)
    expect(tab.composer()?.draft).toBe("First keystrokes surviv")
    expect(tab.press({ key: "x", metaKey: true })).toBe(false)
    // The input now owns normal typing and browser editing.
    expect(tab.actions.takeComposerFocus()).toBe(true)
    expect(tab.press({ key: "x" })).toBe(false)
    expect(tab.composer()?.draft).toBe("First keystrokes surviv")
    tab.actions.closeComposer()
    expect(tab.press({ key: "x" })).toBe(false)
  })

  test("pending-input keys stay immediate while a shared prompt's durable admission waits", async () => {
    const admitted = Effect.runSync(Deferred.make<void>())
    const tab = await bound({ set: () => Deferred.await(admitted) })
    await tab.runtime.runPromise(tab.store.place.update(PLACE, (row) => { row.conversationId = "shared-shortcut"; row.shared = true }))
    tab.press({ key: "k", metaKey: true })
    try {
      expect(tab.press({ key: "a" })).toBe(true)
      expect(tab.composer()?.draft).toBe("a")
      expect(tab.press({ key: "b" })).toBe(true)
      expect(tab.composer()?.draft).toBe("ab")
    } finally { Effect.runSync(Deferred.succeed(admitted, undefined)); await tab.unbind() }
  })

  test("Esc hides the composer and keeps the draft, without stopping the browser", async () => {
    const tab = await bound()
    tab.actions.openComposer("button")
    tab.actions.setDraft("kept")
    expect(tab.press({ key: "Escape" })).toBe(false)
    expect(tab.composer()).toMatchObject({ open: false, draft: "kept" })
  })

  test("an Esc something inside already handled, such as the command menu closing, keeps the composer open", async () => {
    const tab = await bound()
    tab.actions.openComposer("button")
    tab.press({ key: "Escape" }, true)
    expect(tab.composer()?.open).toBe(true)
  })

  test("other keys, and keydowns with no key, change nothing", async () => {
    const tab = await bound()
    for (const init of [{ key: "k" }, { key: "Enter", metaKey: true }, {}, { metaKey: true }]) {
      expect(tab.press(init)).toBe(false)
    }
    expect(tab.composer()?.open).toBe(false)
  })

  test("are unbound when their scope closes", async () => {
    const tab = await bound()
    await tab.unbind()
    expect(tab.press({ key: "k", metaKey: true })).toBe(false)
    expect(tab.composer()?.open).toBe(false)
  })
})


for (const delay of [0, 100, 300] as const) {
  test(`an admitted question survives device reload after ${delay} ms`, async () => {
    const opened = await openChat({ answers: false })
    const base = nodeDevice({ agent: opened.api })
    const host = { ...base, outbox: { ...base.outbox, online: { ...base.outbox.online, isOnline: () => false } } }
    const first = await tabOn(openTab(opened.api, { host, answers: false }))
    const result = asked(await first.actions.ask(`Offline admission ${delay}`))
    expect(await host.outbox.storage.keys()).not.toHaveLength(0)
    await reloadAfter(delay, () => first.close())
    const second = await tabOn(openTab(opened.api, { host, answers: false }))
    await until(() => expect(second.ids()).toContain(result.questionId))
  }, 90_000)
}

for (const later of ["typing", "navigation", "identical retyping", "return navigation"] as const) {
  test(`question admission preserves later ${later}`, async () => {
    const opened = await openChat({ answers: false })
    const base = nodeDevice()
    let enter!: () => void
    let release!: () => void
    const entered = new Promise<void>((resolve) => { enter = resolve })
    const held = new Promise<void>((resolve) => { release = resolve })
    const host = { ...base, outbox: { ...base.outbox, online: { ...base.outbox.online, isOnline: () => false }, storage: { ...base.outbox.storage,
      setMany: async (rows: ReadonlyArray<readonly [string, string]>) => { enter(); await held; return base.outbox.storage.setMany(rows) },
    } } }
    const tab = await tabOn(openTab(opened.api, { host, answers: false }))
    await tab.actions.setDraft("Earlier question")
    const asking = tab.actions.ask("Earlier question")
    try {
      await entered
      if (later === "navigation" || later === "return navigation") {
        await tab.actions.show(crypto.randomUUID())
        if (later === "return navigation") await tab.actions.show(null)
      } else if (later === "identical retyping") {
        await tab.actions.setDraft("Different text")
        await tab.actions.setDraft("Earlier question")
      }
      if (later === "typing" || later === "navigation") await tab.actions.setDraft("Later draft")
    } finally { release(); await asking }
    const expected = later === "typing" || later === "navigation" ? "Later draft" : "Earlier question"
    expect(tab.composer()?.draft).toBe(expected)
    await until(async () => expect((await tab.runtime.runPromise(tab.store.drafts.toArray)).some((row) => row.text === expected)).toBe(true))
  }, 90_000)
}

test("a refused question waits for its recovery row before returning or clearing the draft", async () => {
  const base = nodeDevice()
  const tab = await openChat({ answers: false, host: { ...base, outbox: { ...base.outbox, storage: { ...base.outbox.storage,
    setMany: () => Promise.reject(new Error("quota")),
  } } } })
  const release = Effect.runSync(Deferred.make<void>())
  const unsent = { ...tab.store.unsent, insert: (row: Parameters<typeof tab.store.unsent.insert>[0]) => tab.store.unsent.insert(row).pipe(Effect.map((kept) => ({
    ...kept, persisted: Effect.andThen(Deferred.await(release), kept.persisted),
  }))) }
  await tab.actions.setDraft("Retain until durable")
  let finished = false
  const asking = tab.runtime.runPromise(askAction("Retain until durable").pipe(Effect.provideService(ChatStore, { ...tab.store, unsent }))).then((result) => { finished = true; return result })
  try {
    await until(() => expect(tab.store.unsent.tanstack.size).toBe(1))
    expect(finished).toBe(false)
    expect(tab.composer()?.draft).toBe("Retain until durable")
  } finally { Effect.runSync(Deferred.succeed(release, undefined)); await asking }
}, 90_000)

for (const accepts of [true, false]) {
  test(`repeated Send joins a pending draft while newly typed text remains a separate ${accepts ? "queued" : "unsent"} question`, async () => {
    const opened = await openChat({ answers: false })
    const base = nodeDevice()
    let enter!: () => void
    let release!: () => void
    const entered = new Promise<void>((resolve) => { enter = resolve })
    const held = new Promise<void>((resolve) => { release = resolve })
    const host = { ...base, outbox: { ...base.outbox, online: { ...base.outbox.online, isOnline: () => false }, storage: { ...base.outbox.storage,
      setMany: async (rows: ReadonlyArray<readonly [string, string]>) => { enter(); await held; if (!accepts) throw new Error("quota"); return base.outbox.storage.setMany(rows) },
    } } }
    const tab = await tabOn(openTab(opened.api, { host, answers: false }))
    await tab.actions.setDraft("First question")
    const first = tab.actions.ask("First question")
    let repeated!: ReturnType<typeof tab.actions.ask>
    let later!: ReturnType<typeof tab.actions.ask>
    try {
      await entered
      repeated = tab.actions.ask("First question")
      await tab.actions.setDraft("Later question")
      later = tab.actions.ask("Later question")
    } finally { release() }
    const [a, b, c] = await Promise.all([first, repeated, later])
    expect(a).toEqual(b)
    expect(asked(c).questionId).not.toBe(asked(a).questionId)
    expect((await tab.runtime.runPromise<ReadonlyArray<{ readonly id: string }>, never>(accepts ? tab.store.asking.toArray : tab.store.unsent.toArray)).map((row) => row.id).sort()).toEqual([asked(a).questionId, asked(c).questionId].sort())
  }, 90_000)
}

test("cancelling an admitting Send wakes joined callers and releases its reservation", async () => {
  const opened = await openChat({ answers: false })
  const base = nodeDevice()
  let enter!: () => void
  let release!: () => void
  const entered = new Promise<void>((resolve) => { enter = resolve })
  const held = new Promise<void>((resolve) => { release = resolve })
  const host = { ...base, outbox: { ...base.outbox, online: { ...base.outbox.online, isOnline: () => false }, storage: { ...base.outbox.storage,
    setMany: async (rows: ReadonlyArray<readonly [string, string]>) => { enter(); await held; return base.outbox.storage.setMany(rows) },
  } } }
  const tab = await tabOn(openTab(opened.api, { host, answers: false }))
  await tab.actions.setDraft("Cancel admission")
  const first = tab.runtime.runFork(askAction("Cancel admission"))
  let joined: typeof first | undefined
  try {
    await entered
    joined = tab.runtime.runFork(askAction("Cancel admission"))
    await tab.runtime.runPromise(Effect.yieldNow)
    await tab.runtime.runPromise(Fiber.interrupt(first))
    expect(Exit.hasInterrupts(await tab.runtime.runPromise(Fiber.await(joined)))).toBe(true)
    expect(await tab.runtime.runPromise(Ref.get(tab.store.pendingAsks))).toHaveProperty("size", 0)
    expect(tab.composer()?.draft).toBe("Cancel admission")
  } finally { release(); if (joined !== undefined) await tab.runtime.runPromise(Fiber.interrupt(joined)) }
}, 90_000)


test("a summary lane that cannot proceed reaches the real chat rail and the shared notification store", async () => {
  const tab = await openChat()
  const attention = await tab.runtime.runPromise(Effect.service(AttentionStore))
  await tab.runtime.runPromise(Effect.forkIn(followNotice(tab.store.summaryLane, tab.store.timelineNotices, attention.launches), tab.store.scope))
  tab.queries.timelineNotice.startSyncImmediate()
  await tab.runtime.runPromise(tab.store.summaryLane.stop("credit"))
  await until(() => expect(tab.queries.timelineNotice.toArray).toMatchObject([{ code: "credit", text: "The summary model is out of credit" }]))
  expect((await tab.runtime.runPromise(attention.launches.toArray)).map((row) => row.subject)).toContain("timeline-summaries:credit")
})


test("a chat question refused 401 is held through reload with sign-in and delivered once after sign-in", async () => {
  const { api } = await openApi()
  const browser = browserSession("person-member", (request) => request.method === "POST" && new URL(request.url).pathname === "/api/questions")
  const device = nodeDevice({ agent: api })
  const open = () => tabOn(openTab(api, { ...quick, host: device, transport: browser.transport }))
  const first = await open()
  const { questionId } = asked(await first.actions.ask("Keep this held question"))
  const signIn = (tab: Awaited<ReturnType<typeof open>>) => tab.store.connection.tanstack.get(CONNECTION)?.signIn === true
  await until(() => expect(browser.state.refusals).toBeGreaterThan(0))
  await until(() => expect(signIn(first)).toBe(true))
  expect(first.store.unsent.tanstack.has(questionId)).toBe(false)
  expect(first.queued()).toBe(1)
  await first.close()
  const second = await open()
  await until(() => expect(signIn(second)).toBe(true))
  expect(second.store.unsent.tanstack.has(questionId)).toBe(false)
  await second.close()
  browser.state.cookie = "read"
  const third = await open()
  await until(() => expect(third.synced(questionId)).toBe(true))
  await until(() => expect(third.queued()).toBe(0))
  expect(browser.state.delivered).toBe(1)
  // The queue and connection pill have separate subscriptions; delivery settles before the pill consumes held=false.
  await until(() => expect(signIn(third)).toBe(false), syncWithin)
}, 120_000)
