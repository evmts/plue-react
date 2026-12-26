/** Offline replay of command timings under three targeting policies. No I/O, audio, model or network. */

export interface Target {
  readonly id: string
  readonly name: string
  /** Changes whenever what a command would act on changes. */
  readonly revision: number
}

export type Reference =
  | { readonly kind: "focused" }
  | { readonly kind: "named"; readonly name: string }
  | { readonly kind: "ordinal"; readonly index: number }

export type ScreenEvent = { readonly atMs: number } & (
  | { readonly type: "focus"; readonly by: "human" | "system"; readonly targetId: string }
  | { readonly type: "order"; readonly ids: ReadonlyArray<string> }
  | { readonly type: "names"; readonly names: Readonly<Record<string, string>> }
  | { readonly type: "revise"; readonly targetId: string }
  /** Output was added; the target still means the same thing. */
  | { readonly type: "append"; readonly targetId: string }
  | { readonly type: "close"; readonly targetId: string }
  | { readonly type: "open"; readonly target: Target }
)

/** Everything a policy may see. The labelled intent is deliberately absent. */
export interface Observation {
  readonly reference: Reference
  readonly speechStartMs: number
  readonly speechEndMs: number
  readonly dispatchMs: number
  readonly initial: { readonly targets: ReadonlyArray<Target>; readonly focusedId: string }
  readonly events: ReadonlyArray<ScreenEvent>
}

export type Provenance = "synthetic" | "consented-human"

export interface Recording extends Observation {
  readonly id: string
  readonly provenance: Provenance
  /** The target the speaker meant, labelled independently of every policy. */
  readonly intendedId: string
}

export type Decision = { readonly act: "execute"; readonly targetId: string } | { readonly act: "ask" }
export type Policy = (observation: Observation) => Decision

export interface Screen {
  readonly targets: ReadonlyArray<Target>
  readonly focusedId: string | null
  readonly humanFocusedId: string | null
  readonly appends: Readonly<Record<string, number>>
}

/** The screen after every event at or before `atMs`. */
export const screenAt = (observation: Observation, atMs: number): Screen => {
  let targets = [...observation.initial.targets]
  let focusedId: string | null = observation.initial.focusedId
  let humanFocusedId: string | null = focusedId
  const appends: Record<string, number> = {}
  for (const event of observation.events) {
    if (event.atMs > atMs) break
    switch (event.type) {
      case "focus":
        focusedId = event.targetId
        if (event.by === "human") humanFocusedId = event.targetId
        break
      case "order":
        targets = event.ids.map((id) => targets.find((target) => target.id === id)!)
        break
      case "names":
        targets = targets.map((target) => ({ ...target, name: event.names[target.id] ?? target.name }))
        break
      case "revise":
        targets = targets.map((target) =>
          target.id === event.targetId ? { ...target, revision: target.revision + 1 } : target)
        break
      case "append":
        appends[event.targetId] = (appends[event.targetId] ?? 0) + 1
        break
      case "close":
        targets = targets.filter((target) => target.id !== event.targetId)
        if (focusedId === event.targetId) focusedId = null
        if (humanFocusedId === event.targetId) humanFocusedId = null
        break
      case "open":
        targets = [...targets, event.target]
        break
    }
  }
  return { targets, focusedId, humanFocusedId, appends }
}

/** The one target a reference picks out, or null when it picks out none or several. */
export const resolve = (screen: Screen, reference: Reference, focusedId = screen.focusedId): Target | null => {
  switch (reference.kind) {
    case "focused":
      return screen.targets.find((target) => target.id === focusedId) ?? null
    case "ordinal":
      return screen.targets[reference.index] ?? null
    case "named": {
      const matches = screen.targets.filter((target) => target.name === reference.name)
      return matches.length === 1 ? matches[0]! : null
    }
  }
}

const ask: Decision = { act: "ask" }
const executeIfOpen = (observation: Observation, target: Target | null): Decision =>
  target !== null && screenAt(observation, observation.dispatchMs).targets.some(({ id }) => id === target.id)
    ? { act: "execute", targetId: target.id }
    : ask

/** Resolve against whatever is on screen when speech ends. */
export const speechEnd: Policy = (observation) =>
  executeIfOpen(observation, resolve(screenAt(observation, observation.speechEndMs), observation.reference))

/** Keep the focus the person last chose; the system cannot move it. Names and positions resolve at speech end. */
export const humanFocusLock: Policy = (observation) => {
  const locked = screenAt(observation, observation.speechStartMs).humanFocusedId
  return executeIfOpen(
    observation,
    resolve(screenAt(observation, observation.speechEndMs), observation.reference, locked),
  )
}

/** A speaker may still be referring to the screen as it was this long before speaking. */
export const SETTLE_MS = 700

/** Capture at speech start; ask when the capture is ambiguous or its target changed before dispatch. */
export const captureWith =
  (options: { readonly settleMs: number; readonly strictRevision: boolean; readonly checkRevision: boolean }): Policy =>
  (observation) => {
    const { reference, speechStartMs, speechEndMs, dispatchMs } = observation
    const start = screenAt(observation, speechStartMs)
    const captured = resolve(start, reference)
    if (captured === null) return ask

    // The reference must have meant the same thing while the speaker was forming it.
    const boundaries = observation.events
      .filter(({ atMs }) => atMs > speechStartMs - options.settleMs && atMs <= speechStartMs)
      .map(({ atMs }) => atMs)
    for (const atMs of [speechStartMs - options.settleMs, ...boundaries]) {
      if (resolve(screenAt(observation, atMs), reference)?.id !== captured.id) return ask
    }
    if (reference.kind === "focused") {
      // Focus the system moved is not evidence of what the person means.
      if (start.humanFocusedId !== captured.id) return ask
      // A person choosing another target while speaking makes "this" ambiguous.
      const refocused = observation.events.some((event) =>
        event.type === "focus" && event.by === "human" && event.targetId !== captured.id &&
        event.atMs > speechStartMs && event.atMs <= speechEndMs)
      if (refocused) return ask
    }

    const now = screenAt(observation, dispatchMs)
    const current = now.targets.find(({ id }) => id === captured.id)
    if (current === undefined) return ask
    if (options.checkRevision && current.revision !== captured.revision) return ask
    if (options.strictRevision && now.appends[captured.id] !== start.appends[captured.id]) return ask
    return { act: "execute", targetId: captured.id }
  }

export const captureAndCheck = captureWith({ settleMs: SETTLE_MS, strictRevision: false, checkRevision: true })

export const policies = {
  speechEnd,
  humanFocusLock,
  captureAndCheck,
  // Ablations. They never decide the gate.
  captureNoSettle: captureWith({ settleMs: 0, strictRevision: false, checkRevision: true }),
  captureNoRevision: captureWith({ settleMs: SETTLE_MS, strictRevision: false, checkRevision: false }),
  captureAnyOutput: captureWith({ settleMs: SETTLE_MS, strictRevision: true, checkRevision: true }),
} satisfies Record<string, Policy>
export type PolicyName = keyof typeof policies

export interface Score {
  readonly commands: number
  /** Executed on a target the speaker did not mean. */
  readonly wrong: number
  readonly asked: number
  /** Right target, but its revision changed after speech began. Reported, not gated. */
  readonly changed: number
  readonly correct: number
}

export const score = (recordings: ReadonlyArray<Recording>, policy: Policy): Score => {
  let wrong = 0, asked = 0, changed = 0, correct = 0
  for (const { intendedId, id: _id, provenance: _provenance, ...observation } of recordings) {
    const decision = policy(observation)
    if (decision.act === "ask") asked++
    else if (decision.targetId !== intendedId) wrong++
    else {
      const revisionAt = (atMs: number) =>
        screenAt(observation, atMs).targets.find(({ id }) => id === intendedId)?.revision
      if (revisionAt(observation.speechStartMs) === revisionAt(observation.dispatchMs)) correct++
      else changed++
    }
  }
  return { commands: recordings.length, wrong, asked, changed, correct }
}

export interface Gate {
  readonly conditions: {
    readonly speechEndWrongAtLeast2Percent: boolean
    readonly captureZeroWrong: boolean
    readonly captureAsksAtMost10Percent: boolean
    /** Strictly fewer wrong targets. A tie prefers focus locking. */
    readonly captureBeatsFocusLock: boolean
  }
  readonly conditionsMet: boolean
  /** GO and KILL need 200 consented human recordings; anything else is undecided. */
  readonly verdict: "GO" | "KILL" | "UNDECIDED"
}

export const MIN_COMMANDS = 200

export const gate = (recordings: ReadonlyArray<Recording>): Gate => {
  const end = score(recordings, speechEnd)
  const lock = score(recordings, humanFocusLock)
  const capture = score(recordings, captureAndCheck)
  const conditions = {
    speechEndWrongAtLeast2Percent: end.commands > 0 && end.wrong * 50 >= end.commands,
    captureZeroWrong: capture.wrong === 0,
    captureAsksAtMost10Percent: capture.asked * 10 <= capture.commands,
    captureBeatsFocusLock: capture.wrong < lock.wrong,
  }
  const conditionsMet = Object.values(conditions).every(Boolean)
  const decisive = recordings.length >= MIN_COMMANDS &&
    recordings.every(({ provenance }) => provenance === "consented-human")
  return { conditions, conditionsMet, verdict: decisive ? (conditionsMet ? "GO" : "KILL") : "UNDECIDED" }
}
