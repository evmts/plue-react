import type { Outbox } from "@smthrs/effect-tanstack-db"
import { Clock, Deferred, Effect, Metric, Option, Ref, type Types } from "effect"
import { Clipboard } from "../../clipboard.vibe"
import { codeOf } from "../../errorCode"
import { FlowDispatch } from "../../flows/dispatch.vibe"
import { MAX_QUESTION_LENGTH } from "./contract"
import { beginDraftWrite, saveTakenBack } from "./draftWrite"
import { askFailures, composerOpens, historyLoads, questionsAsked, syncRetries, unsentActions } from "./metrics"
import {
  type Asking,
  COMPOSER,
  type Composer,
  CONNECTION,
  type CopyAnswer,
  type EditAnswer,
  HISTORY,
  HOME_DRAFT,
  PLACE,
  type Source,
  type QuestionSubmitted,
} from "./schema"
import type { FormValues } from "../views/schema"
import { type DraftSelection, SharedPrompt } from "./sharedPrompt"
import { ChatStore, keepUnsent, timeFirstText } from "./store"

// What a person does, as Effects that finish synchronously. The chat layer (chat.ts) binds each to a plain function
// that frontends call, so an action's writes show before its event handler returns. Sending runs in the outbox, never
// in an action: an action only writes to this device.

/** How a person reached the composer. */
export type Via = "shortcut" | "button"

const composerNow = Effect.gen(function* () {
  const { composer } = yield* ChatStore
  return Option.getOrThrow(yield* composer.get(COMPOSER))
})

const changeComposer = (recipe: (composer: Types.Mutable<Composer>) => void) =>
  Effect.gen(function* () {
    const { composer } = yield* ChatStore
    yield* composer.update(COMPOSER, recipe)
  }).pipe(Effect.orDie)

/** Shows the composer. Counted only when it was hidden. */
export const openComposer = (via: Via) =>
  Effect.gen(function* () {
    if ((yield* composerNow).open) return
    yield* changeComposer((composer) => {
      composer.open = true
      composer.focusRequested = true
    })
    yield* Metric.update(Metric.withAttributes(composerOpens, { via }), 1)
  })

/** Hides the composer. The draft stays. */
export const closeComposer = changeComposer((composer) => {
  composer.open = false
  composer.focusRequested = false
})

/** Claims this opening's focus request once, when a frontend has an input to focus. */
export const takeComposerFocus = Effect.gen(function* () {
  if (!(yield* composerNow).focusRequested) return false
  yield* changeComposer((composer) => {
    composer.focusRequested = false
  })
  return true
})

export const toggleComposer = (via: Via) =>
  Effect.flatMap(composerNow, ({ open }) => (open ? closeComposer : openComposer(via)))

/** Which conversation this tab shows, and whether its prompt is shared. */
const placeRow = Effect.flatMap(ChatStore, ({ place }) => Effect.map(place.get(PLACE), Option.getOrThrow))

/**
 * The person made the composer's draft `draft`, with `selection` after. On a branch its owner shared, the draft is the
 * branch's prompt (`SharedPrompt`, docs/features/coedit.md#the-prompt): the change goes to everyone typing it, and the
 * prompt keeps it across reloads. Anywhere else the draft is this person's alone, and the device keeps it for the
 * conversation (`keepDraft`), as Slack, Linear and GitHub keep a draft per person.
 */
/** Admission cleanup opts into the actual private-draft persistence receipt. Ordinary typing stays synchronous. */
export const setDraft = (draft: string, selection?: DraftSelection, awaitPersistence = false) =>
  Effect.gen(function* () {
    const base = (yield* composerNow).draft
    yield* mirrorDraft(draft)
    const shared = yield* Effect.serviceOption(SharedPrompt)
    if (Option.isSome(shared) && (yield* placeRow).shared) return yield* shared.value.set(draft, { base, selection })
    yield* keepDraft(draft, awaitPersistence)
  })

/** The composer's draft becomes `draft`, as the shared prompt now reads with everyone's typing in it. */
export const mirrorDraft = (draft: string, generation?: string | null) =>
  Effect.andThen(Effect.flatMap(ChatStore, (store) => Ref.update(store.draftRevision, (revision) => revision + 1)), changeComposer((composer) => {
    if (generation === null) delete composer.generation
    else if (generation !== undefined) composer.generation = generation
    else if (composer.draft !== draft || composer.generation === undefined) composer.generation = crypto.randomUUID()
    composer.draft = draft
  }))

/**
 * Keeps `draft` on the device for the conversation this tab shows, or forgets it when it is empty. The composer is
 * `saved` once the device has stored it, unless the draft changed since.
 */
const keepDraft = (draft: string, awaitPersistence = false) =>
  Effect.gen(function* () {
    const { drafts, draftWrites, draftRevision, scope } = yield* ChatStore
    const key = (yield* placeNow) ?? HOME_DRAFT
    const revision = yield* Ref.get(draftRevision)
    const generation = (yield* composerNow).generation
    const receipt = yield* beginDraftWrite({ drafts, draftWrites }, key, draft, generation)
    yield* changeComposer((composer) => { composer.saved = receipt === undefined })
    if (receipt === undefined || receipt.text !== draft || receipt.generation !== generation) return
    const persisted = receipt.persisted.pipe(Effect.andThen(Effect.gen(function* () {
      const latest = draftWrites.get(key)
      if (latest !== undefined && latest !== receipt) return
      draftWrites.delete(key)
      if (((yield* placeNow) ?? HOME_DRAFT) !== key || (yield* Ref.get(draftRevision)) !== revision) return
      yield* changeComposer((composer) => {
        if (composer.draft === draft && composer.generation === generation) composer.saved = true
      })
    })))
    // Admission cleanup awaits this actual transaction; ordinary typing continues to save in the background.
    if (awaitPersistence) yield* persisted
    else yield* persisted.pipe(Effect.ignore, Effect.forkIn(scope))
  }).pipe(Effect.orDie)

/** The draft the device kept for the conversation this tab shows; empty when none. */
const keptDraft = Effect.gen(function* () {
  const { drafts } = yield* ChatStore
  const kept = yield* drafts.get((yield* placeNow) ?? HOME_DRAFT)
  return Option.getOrElse(kept, () => ({ text: "", generation: undefined }))
})

/**
 * Puts the draft the device kept for the conversation this tab shows into the composer, unless the person has already
 * typed there: what a reload finds. A shared prompt takes it in as it opens (`followPrompt`).
 */
export const restoreDraft = Effect.gen(function* () {
  const draft = yield* keptDraft
  if (draft.text === "" || (yield* composerNow).draft !== "") return
  yield* mirrorDraft(draft.text, draft.generation ?? null)
  yield* keepDraft(draft.text)
  yield* Effect.logInfo("chat draft restored").pipe(Effect.annotateLogs({ "draft.length": draft.text.length }))
}).pipe(Effect.annotateLogs({ feature: "chat" }))

/**
 * Whether the prompt of the branch this tab shows is shared: its owner shared the branch (`true`), or took the last
 * share away (`false`). The composer keeps what it shows: shared, the device's draft goes into the prompt
 * (`followPrompt`, src/features/coedit/actions.ts); no longer shared, the device keeps the composer's draft as this
 * person's own.
 */
export const share = (shared: boolean) =>
  Effect.gen(function* () {
    const { place } = yield* ChatStore
    if ((yield* placeRow).shared === shared) return
    yield* place.update(PLACE, (row) => void (row.shared = shared)).pipe(Effect.orDie)
    if (!shared) yield* keepDraft((yield* composerNow).draft)
    yield* Effect.logInfo("chat prompt shared").pipe(Effect.annotateLogs({ shared }))
  }).pipe(Effect.annotateLogs({ feature: "chat" }))

// A question the outbox couldn't take stays on the device as unsent, so it is never lost. Its storage failing is a
// failure, Warn by its code; a tab that doesn't lead the outbox is a state the tab leaves by taking the lead, Info.
const notAdmitted = (row: Asking, refused: Outbox.NotAdmitted) =>
  Effect.gen(function* () {
    const store = yield* ChatStore
    yield* Effect.flatten(keepUnsent(store.unsent, row, "not_admitted"))
    yield* Metric.update(Metric.withAttributes(askFailures, { reason: "not_admitted" }), 1)
    yield* (refused.reason === "follower" ? Effect.logInfo : Effect.logWarning)("question not admitted").pipe(
      Effect.annotateLogs({
        questionId: row.id,
        reason: refused.reason,
        ...(refused.reason === "storage" ? { outcome: "failed", errorCode: codeOf(refused) } : {}),
      }),
    )
  })

/**
 * The person is using this tab (it got focus): it leads the outbox at once, so what they ask here is sent from here
 * (decision 0002 §1). It finishes before it returns; the lead is taken a moment later.
 */
export const lead = Effect.gen(function* () {
  const store = yield* ChatStore
  yield* Effect.forkIn(store.lead, store.scope)
})

/**
 * Puts a question into the outbox: its row shows at once, queued until Postgres has it. A question the outbox can't
 * take, now or when it stores it, stays unsent (`not_admitted`). Succeeds with whether the outbox took it now. Asked in
 * a tab that doesn't lead, the tab takes the lead, and sends the question once it leads (chat.ts).
 */
const admit = (row: Asking) =>
  Effect.gen(function* () {
    const store = yield* ChatStore
    const write = yield* store.outbox.transact("ask", { idempotencyKey: row.id, joinExisting: true }, Effect.asVoid(store.asking.insert(row)))
    return yield* write.admitted.pipe(
      Effect.as(true),
      Effect.catch((refused) => Effect.andThen(Effect.ignore(write.settled), Effect.as(notAdmitted(row, refused), false))),
    )
  }).pipe(
    // `transact` refuses at once only in a tab that doesn't lead (`follower`); a refusing storage fails `admitted`.
    Effect.catchTag("NotAdmitted", (refused) => Effect.as(Effect.andThen(notAdmitted(row, refused), lead), false)),
    Effect.orDie,
  )

/** The branch conversation this tab shows and asks in, or `undefined` for the home conversation. */
const placeNow = Effect.gen(function* () {
  const { place } = yield* ChatStore
  return Option.getOrThrow(yield* place.get(PLACE)).conversationId ?? undefined
})

/**
 * What this tab shows and asks in now: the home conversation's window, or the branch conversation's (decision 0013 §1).
 */
const windowNow = Effect.gen(function* () {
  const store = yield* ChatStore
  const conversationId = yield* placeNow
  const branch = conversationId === undefined ? undefined : yield* store.open(conversationId)
  return branch ?? store
})

/**
 * Shows a branch's conversation in this tab, and asks there from now on (decision 0013 §1); `null` shows the home
 * conversation. `shared` says its owner shared the branch, which makes its prompt one its people type together. It
 * opens the conversation first, so a frontend reading it finds it opened. Nothing already asked moves: a question keeps
 * the conversation it was asked in. The composer shows that conversation's draft.
 */
export const show = (conversationId: string | null, shared = false) =>
  Effect.gen(function* () {
    const store = yield* ChatStore
    if (conversationId !== null) yield* store.open(conversationId)
    // The home conversation's prompt is never shared.
    const place = { conversationId, shared: conversationId !== null && shared }
    if ((yield* placeRow).conversationId === conversationId) return yield* share(place.shared)
    yield* store.place.update(PLACE, (row) => void Object.assign(row, place)).pipe(Effect.orDie)
    // The composer shows the draft the device kept for the conversation shown; a shared prompt takes it in as it opens,
    // and brings its own text. The draft it had stays with its own conversation.
    const draft = yield* keptDraft
    yield* mirrorDraft(draft.text, draft.generation ?? null)
    yield* keepDraft(draft.text)
    yield* Effect.logInfo("chat conversation shown").pipe(
      Effect.annotateLogs({ conversation: conversationId === null ? "home" : "branch" }),
    )
  }).pipe(Effect.annotateLogs({ feature: "chat" }))

export type AskResult =
  | QuestionSubmitted
  | { readonly asked: false; readonly reason: "empty" | "too_long" }

/** Where a question asked from a view came from, and the values sent with it (docs/features/views.md). */
export interface FromView {
  readonly source: Source
  readonly data?: FormValues
  /** The conversation the view is in: a branch's, or the home conversation's when absent. */
  readonly conversationId?: string
}

/**
 * Asks Smithers `text`, trimmed: the question shows at once at the end of the conversation and the draft clears,
 * online or not, while an answer streams or not. The outbox sends it (store.ts). A blank question or one over
 * `MAX_QUESTION_LENGTH` changes nothing, so the draft stays. Sent from a view (`from`), it names the view and carries
 * the values, goes to the view's own conversation, and leaves the draft as it is.
 */
const askAdmitted = (question: string, from: FromView | undefined, conversationId: string | undefined, draft: string, revision: number, store: ChatStore["Service"], clearDraft: boolean): Effect.Effect<QuestionSubmitted, never, ChatStore> =>
  Effect.gen(function* () {
    const questionId = crypto.randomUUID()
    const answerId = crypto.randomUUID()
    const askedAt = yield* Clock.currentTimeMillis
    // Include rows restored or admitted by another tab. The outbox persists its own admission sequence for delivery.
    yield* store.unsent.restored.pipe(Effect.ignore)
    const latestQueued = (rows: ReadonlyArray<{ readonly queuedAt: number }>) => rows.reduce((max, row) => Math.max(max, row.queuedAt), 0)
    const restored = Math.max(latestQueued(yield* store.asking.toArray), latestQueued(yield* store.unsent.toArray))
    const queuedAt = yield* Ref.updateAndGet(store.lastQueuedAt, (last) => Math.max(askedAt, restored + 1, last + 1))
    const queued = Option.getOrThrow(yield* store.connection.get(CONNECTION)).status !== "up"
    const homeConversationId = conversationId === undefined ? store.home() : undefined
    yield* admit({
      id: questionId,
      answerId,
      text: question,
      queuedAt,
      v: 2,
      ...(conversationId === undefined ? {} : { conversationId }),
      ...(homeConversationId === undefined ? {} : { homeConversationId }),
      ...(from === undefined ? {} : { source: from.source }),
      ...(from?.data === undefined ? {} : { data: from.data }),
    }).pipe(
      Effect.withSpan("chat.ask", { attributes: { questionId, answerId, "question.length": question.length } }),
    )
    if (clearDraft && from === undefined && (yield* placeNow) === conversationId && (yield* composerNow).draft === draft && (yield* Ref.get(store.draftRevision)) === revision) yield* setDraft("")
    yield* Metric.update(Metric.withAttributes(questionsAsked, { queued: String(queued) }), 1)
    yield* Effect.forkIn(timeFirstText(answerId, askedAt, conversationId), store.scope, { startImmediately: true })
    yield* Effect.logInfo("question asked").pipe(
      Effect.annotateLogs({ questionId, answerId, "question.length": question.length, queued }),
    )
    return { asked: true, questionId, answerId } as const
  })

export const ask = (text: string, from?: FromView): Effect.Effect<AskResult, never, ChatStore> => submit(text, from, true)

/** `ask`, where `clearDraft` says whether the composer's draft was the question: Retry on an answer asks without it. */
const submit = (text: string, from: FromView | undefined, clearDraft: boolean): Effect.Effect<AskResult, never, ChatStore> =>
  Effect.gen(function* () {
    const question = text.trim()
    if (question === "") return { asked: false, reason: "empty" } as const
    if (question.length > MAX_QUESTION_LENGTH) return { asked: false, reason: "too_long" } as const
    const store = yield* ChatStore
    const conversationId = from === undefined ? yield* placeNow : from.conversationId
    const draft = (yield* composerNow).draft
    const revision = from === undefined ? yield* Ref.get(store.draftRevision) : 0
    const key = JSON.stringify([conversationId, question, revision, from?.source, from?.data, clearDraft])
    return yield* Effect.uninterruptibleMask((restore) => Effect.gen(function* () {
      const pending = yield* Deferred.make<QuestionSubmitted>()
      const existing = yield* Ref.modify(store.pendingAsks, (held) => held.has(key)
        ? [held.get(key), held] as const
        : [undefined, new Map(held).set(key, pending)] as const)
      if (existing !== undefined) return yield* restore(Deferred.await(existing))
      // Reserve and install cleanup atomically, so cancellation cannot strand another Send.
      return yield* restore(askAdmitted(question, from, conversationId, draft, revision, store, clearDraft)).pipe(Effect.onExit((exit) =>
        Effect.andThen(Deferred.done(pending, exit), Ref.update(store.pendingAsks, (held) => { const next = new Map(held); next.delete(key); return next }))))
    }))
  }).pipe(Effect.annotateLogs({ feature: "chat" }))

const unsentRow = (id: string) =>
  Effect.gen(function* () {
    const { unsent } = yield* ChatStore
    return yield* unsent.get(id)
  })

const dropUnsent = (id: string, action: "edit" | "discard" | "retry") =>
  Effect.gen(function* () {
    const { unsent } = yield* ChatStore
    yield* unsent.delete(id).pipe(Effect.orDie)
    yield* Metric.update(Metric.withAttributes(unsentActions, { action }), 1)
    yield* Effect.logInfo("unsent question handled").pipe(Effect.annotateLogs({ questionId: id, action }))
  })

type UnsentOutcome = EditAnswer["outcome"]

/**
 * Runs `action`, an Edit's or a Retry's, as the one thing happening to unsent question `id` until it answers: Discard and
 * Retry leave the question to it, and an Edit answers what it answers (`ChatStore.unsentClaims`). When another action
 * holds the question, runs `whenHeld` with that action's answer instead.
 */
const claimUnsent = (
  id: string,
  action: Effect.Effect<UnsentOutcome, never, ChatStore>,
  whenHeld: (held: Deferred.Deferred<UnsentOutcome>) => Effect.Effect<UnsentOutcome, never, ChatStore>,
) =>
  Effect.flatMap(ChatStore, ({ unsentClaims }) => Effect.uninterruptibleMask((restore) => Effect.gen(function* () {
    const pending = yield* Deferred.make<UnsentOutcome>()
    const held = yield* Ref.modify(unsentClaims, (claims) => claims.has(id)
      ? [claims.get(id), claims] as const
      : [undefined, new Map(claims).set(id, pending)] as const)
    if (held !== undefined) return yield* restore(whenHeld(held))
    // Claim and release atomically, so cancellation cannot leave the question held.
    return yield* restore(action).pipe(Effect.onExit((exit) =>
      Effect.andThen(Deferred.done(pending, exit), Ref.update(unsentClaims, (claims) => { const next = new Map(claims); next.delete(id); return next }))))
  })))

/** Discard or Retry found the question held by an Edit or a Retry still under way: it is left to that one. */
const leftUnsent = (id: string, action: "discard" | "retry") =>
  Effect.logInfo("unsent question held").pipe(Effect.annotateLogs({ questionId: id, action }))

/**
 * Edit on an unsent question: its text becomes the draft of the conversation it was asked in. The unsent row stays
 * until this device has stored that draft, including on a shared branch, and the question is this Edit's meanwhile.
 */
export const editUnsent = (id: string): Effect.Effect<UnsentOutcome, never, ChatStore> =>
  claimUnsent(id, takeBackUnsent(id), (held) => Deferred.await(held)).pipe(Effect.annotateLogs({ feature: "chat" }))

const takeBackUnsent = (id: string) =>
  Effect.gen(function* () {
    const store = yield* ChatStore
    const row = yield* unsentRow(id)
    if (Option.isNone(row)) return "not_found" as const
    const { text, conversationId } = row.value
    const revision = yield* Ref.get(store.draftRevision)
    const generation = crypto.randomUUID()
    const key = conversationId ?? HOME_DRAFT
    const write = yield* Effect.result(beginDraftWrite(store, key, text, generation))
    if (write._tag === "Failure" || !write.success) return "failed" as const
    const receipt = write.success
    const saved = yield* Effect.result(receipt.persisted)
    // A newer draft owns the conversation now. Leave this question available to edit again.
    const current = yield* store.drafts.get(key)
    if (store.draftWrites.get(key) === receipt) store.draftWrites.delete(key)
    if (saved._tag === "Failure" || Option.isNone(current) || current.value.generation !== generation) return "failed" as const
    if ((yield* placeNow) === conversationId) {
      if ((yield* placeRow).shared) {
        // Others' typing changes a shared prompt but not this device's stored draft: only the revision shows it.
        if ((yield* Ref.get(store.draftRevision)) !== revision) return "failed" as const
        yield* setDraft(text)
      } else {
        // Typing here would have changed the stored draft's generation. Leaving and coming back during the save shows
        // this stored draft (`show`), so the composer may have it already.
        if ((yield* composerNow).generation !== generation) yield* mirrorDraft(text, generation)
        yield* changeComposer((composer) => { composer.saved = true })
      }
      yield* openComposer("button")
    }
    yield* dropUnsent(id, "edit")
    return "edited" as const
  })

/** Discard on an unsent question: it goes, unless an Edit or a Retry of it is under way. Never waits. */
export const discardUnsent = (id: string) =>
  Effect.gen(function* () {
    const { unsentClaims } = yield* ChatStore
    if (Option.isNone(yield* unsentRow(id))) return
    if ((yield* Ref.get(unsentClaims)).has(id)) return yield* leftUnsent(id, "discard")
    yield* dropUnsent(id, "discard")
  }).pipe(Effect.annotateLogs({ feature: "chat" }))

/**
 * Retry on a question the outbox couldn't take: the outbox takes it again, under its own ids, where it was, unless an
 * Edit or a Retry of it is under way. An Edit meanwhile answers `sent` once the outbox has it.
 */
export const resendUnsent = (id: string) =>
  claimUnsent(id, resend(id), () => Effect.as(leftUnsent(id, "retry"), "failed" as const)).pipe(
    Effect.asVoid,
    Effect.annotateLogs({ feature: "chat" }),
  )

const resend = (id: string) =>
  Effect.gen(function* () {
    const row = yield* unsentRow(id)
    if (Option.isNone(row)) return "not_found" as const
    const { answerId, text, queuedAt, conversationId, homeConversationId, source, data } = row.value
    // The unsent row goes only once the outbox has the question again, so it never vanishes in between: until then
    // it hides the queued row. It is sent to the conversation it was asked in, from the view it was sent from.
    const again: Asking = {
      id,
      answerId,
      text,
      queuedAt,
      v: 2,
      ...(conversationId === undefined ? {} : { conversationId }),
      ...(homeConversationId === undefined ? {} : { homeConversationId }),
      ...(source === undefined ? {} : { source }),
      ...(data === undefined ? {} : { data }),
    }
    if (!(yield* admit(again))) return "failed" as const
    yield* dropUnsent(id, "retry")
    return "sent" as const
  })

/**
 * Sends every question the outbox couldn't take, in the order asked: what a tab does when it comes to lead the outbox,
 * so a question asked while another tab led is sent once this one leads.
 */
export const resendUnadmitted = Effect.gen(function* () {
  const { unsent } = yield* ChatStore
  const waiting = (yield* unsent.toArray).filter(({ reason }) => reason === "not_admitted")
  const ordered = [...waiting].sort((left, right) => left.queuedAt - right.queuedAt)
  yield* Effect.forEach(ordered, ({ id }) => resendUnsent(id), { discard: true })
})

/**
 * Retry on an answer Smithers couldn't give: asks its question again, under new ids, in the conversation shown. The
 * composer's draft and a shared prompt stay as they are: the draft was never the question. An answer whose question
 * this device doesn't have (yet) is not retried.
 */
export const retryAnswer = (answerId: string) =>
  Effect.gen(function* () {
    const { messages } = yield* windowNow
    const answer = yield* messages.get(answerId)
    if (Option.isNone(answer) || answer.value.questionId === null) return
    const question = yield* messages.get(answer.value.questionId)
    if (Option.isNone(question)) return
    yield* submit(question.value.text, undefined, false)
  })

/** Widens the window to message `id`, which the rail spans and the transcript hasn't shown yet. */
export const showMessage = (id: string) => Effect.gen(function* () {
  const store = yield* ChatStore
  const shown = yield* windowNow
  const rows = yield* shown.everything.toArray
  const position = rows.findIndex((row) => row.id === id || `unsent:${row.id}` === id)
  if (position === -1) return
  const now = Option.getOrThrow(yield* shown.history.get(HISTORY))
  if (position >= rows.length - now.limit) return
  const limit = rows.length - position + store.pageSize
  yield* shown.latest.setWindow({ limit }).pipe(Effect.orDie, Effect.forkIn(store.scope, { startImmediately: true }))
  yield* shown.history.update(HISTORY, (history) => {
    history.limit = limit
    history.earlier = rows.length > limit
  })
  yield* Metric.update(historyLoads, 1)
})

/**
 * Shows the page of messages before the ones shown. The device has them all, so the window moves without the network;
 * TanStack DB applies it a moment later.
 */
export const loadEarlier = Effect.gen(function* () {
  const store = yield* ChatStore
  const shown = yield* windowNow
  const now = Option.getOrThrow(yield* shown.history.get(HISTORY))
  if (!now.earlier) return
  const limit = now.limit + store.pageSize
  yield* shown.latest.setWindow({ limit }).pipe(Effect.orDie, Effect.forkIn(store.scope, { startImmediately: true }))
  yield* shown.history.update(HISTORY, (history) => {
    history.limit = limit
    history.earlier = (shown.conversation.tanstack.size as number) > limit
  })
  yield* Metric.update(historyLoads, 1)
}).pipe(Effect.orDie)

/**
 * How a person asked to sync and send now: the Retry button, the browser coming back online, or the device adopted in
 * place by the person who signed in, whose requests now go as theirs (decision 0023, "Adopting a fresh device").
 */
export type RetryVia = "button" | "online" | "adopted"

/** Syncs and sends now: every shape request and write waiting out its backoff goes at once. */
export const retry = (via: RetryVia) =>
  Effect.gen(function* () {
    const store = yield* ChatStore
    if (via === "online") yield* store.browserOffline(false)
    yield* store.retryNow
    yield* Metric.update(Metric.withAttributes(syncRetries, { via }), 1)
    yield* Effect.logInfo("chat retried").pipe(Effect.annotateLogs({ via }))
  }).pipe(Effect.annotateLogs({ feature: "chat" }))

/** The browser went offline: the pill says so at once. */
export const wentOffline = Effect.gen(function* () {
  const store = yield* ChatStore
  yield* store.browserOffline(true)
})

// --- Message controls (docs/features/chat.md#message-controls) ---

/** Every row of the conversation this tab shows, in order. */
const conversationNow = Effect.flatMap(windowNow, (shown) => shown.conversation.toArray)

/**
 * What Copy puts on the clipboard: the text of message `messageId` in the conversation this tab shows, or, without one,
 * of Smithers' latest finished answer there. None for a message it doesn't show, a view, or an answer that is still
 * streaming or failed.
 */
export const copyableText = (messageId?: string) =>
  Effect.map(conversationNow, (rows) => {
    const copyable = rows.filter(({ role, status }) => role !== "view" && status !== "streaming" && status !== "failed")
    const found = messageId === undefined
      ? copyable.filter(({ role }) => role === "assistant").at(-1)
      : copyable.find(({ id }) => id === messageId)
    return Option.fromNullishOr(found?.text)
  })

/**
 * The tab's side of `chat/copy` (src/features/chat/tab.ts): writes the message's text through the host's clipboard.
 * Answers `copied`, `failed` when the clipboard refused, or `not_found`.
 */
export const copyToClipboard = (messageId?: string): Effect.Effect<CopyAnswer["outcome"], never, ChatStore | Clipboard> =>
  Effect.gen(function* () {
    const text = yield* copyableText(messageId)
    if (Option.isNone(text)) return "not_found"
    return yield* (yield* Clipboard).write(text.value).pipe(
      Effect.as("copied" as const),
      Effect.orElseSucceed(() => "failed" as const),
    )
  })

const waiting = (status: string) => status === "queued" || status === "unsent"

/**
 * The question Edit takes back: `questionId` in the conversation this tab shows, whatever its status, or, without one,
 * the latest of this device's questions there that Postgres doesn't have yet, queued in the outbox or unsent.
 */
const editable = (questionId?: string) =>
  Effect.map(conversationNow, (rows) =>
    Option.fromNullishOr(
      questionId === undefined
        ? rows.filter(({ status }) => waiting(status)).at(-1)
        : rows.find(({ id, role }) => id === questionId && role === "user"),
    ))

/**
 * The tab's side of `chat/edit` (src/features/chat/tab.ts): takes a question that Smithers doesn't have yet back into
 * the composer, which opens with its text. An unsent question goes as its Edit does (`editUnsent`). A queued one leaves
 * the outbox first, under the outbox's own lock (`Outbox.handoff`): it is taken back before it is sent, or sent and
 * not taken back, never both. The outbox keeps it parked until the device has stored it as the draft of the conversation
 * it was asked in, so a refused save or a closed tab loses nothing: the next opening restores that draft (`writes.ts`).
 * A tab that doesn't lead the outbox takes the lead first. Answers `edited`, `not_found`, `sent` when the outbox is
 * sending it or has sent it, or `failed` when the outbox couldn't take it back or the device didn't store the draft.
 */
export const takeBack = (questionId?: string): Effect.Effect<EditAnswer["outcome"], never, ChatStore> =>
  Effect.gen(function* () {
    const store = yield* ChatStore
    // The conversation the question is taken back into, as the person may show another while the outbox waits.
    const from = (yield* placeNow) ?? HOME_DRAFT
    const found = yield* editable(questionId)
    if (Option.isNone(found)) return "not_found"
    const question = found.value
    // Postgres has it: the shape delivered its row before the outbox heard its send answered.
    if (!waiting(question.status)) return "sent"
    if (question.status === "unsent") return yield* editUnsent(question.id)
    const accept = Effect.gen(function* () {
      // Keep a private copy even on a shared prompt, whose collaboration receipt is not a device draft receipt.
      yield* saveTakenBack(store.drafts, from, question.text)
      if (((yield* placeNow) ?? HOME_DRAFT) === from) {
        yield* setDraft(question.text, undefined, true)
        yield* openComposer("button")
      }
    })
    const withdraw = store.outbox.handoff(question.id, accept)
    const outcome = yield* withdraw.pipe(
      // expected: a follower tab takes the lead and withdraws again
      Effect.catchIf((error) => error._tag === "NotWithdrawn" && error.reason === "follower", () => Effect.andThen(store.lead, withdraw)),
      Effect.as("edited" as const),
      // expected: the edit logs this outcome as its own line
      Effect.catchTag("NotWithdrawn", ({ reason }) =>
        Effect.succeed(reason === "gone" || reason === "sending" ? "sent" as const : "failed" as const)),
      // expected: a failed draft save retains the outbox's recovery record and reports no completed edit
      Effect.catch(() => Effect.succeed("failed" as const)),
    )
    yield* Effect.logWithLevel(outcome === "failed" ? "Warn" : "Info")("queued question taken back").pipe(
      Effect.annotateLogs({ questionId: question.id, outcome }),
    )
    return outcome
  }).pipe(Effect.annotateLogs({ feature: "chat" }))

/**
 * Copy on a message: `chat/copy`, door `button`. Succeeds with whether the text is on the clipboard of this tab, which
 * the dispatch writes through the flow's step (`copyToClipboard`).
 */
export const copy = (messageId: string) =>
  Effect.gen(function* () {
    const dispatched = yield* Effect.result((yield* FlowDispatch).dispatch("chat/copy", { messageId }, { door: "button" }))
    return dispatched._tag === "Success" && dispatched.success._tag === "Done" && dispatched.success.value.copied
  })

/**
 * Edit on a queued question: `chat/edit`, door `button`, in the background. The question's text shows in the composer
 * once the outbox gave it back (`takeBack`); if it is already on its way, it stays where it is.
 */
export const edit = (questionId: string) =>
  Effect.gen(function* () {
    const store = yield* ChatStore
    const flows = yield* FlowDispatch
    yield* flows.dispatch("chat/edit", { questionId }, { door: "button" }).pipe(Effect.ignore, Effect.forkIn(store.scope))
  })
