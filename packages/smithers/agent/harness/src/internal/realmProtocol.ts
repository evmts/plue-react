/** Shared guest protocol and retained-memory accounting for both Code Mode engines.
 * @since 1.0.0-rc.24
 */

import { Option, Schema } from "effect"
import * as Cell from "../Cell.ts"
import * as QuickJSLifecycle from "../QuickJSLifecycle.ts"
import * as Sandbox from "../Sandbox.ts"
import * as bytes from "./bytes.ts"
import * as elide from "./elide.ts"
import * as printChannel from "./printChannel.ts"
import { refusal } from "./refusal.ts"

/**
 * Every intrinsic the host's own realm-side code reads, bound before a cell runs.
 *
 * A global script may rebind `Object`, and under a per-cell realm that cost the
 * cell that did it and nothing else. Under a realm that outlives the cell it
 * costs the run: `encode` reaches `Object.keys` at call time, so one top-level
 * `const Object = {}` in frame 3 makes every `ctx.call` and every
 * `console.log` from frame 4 on die on `TypeError: not a function`, with no
 * name in the failure to connect it to the declaration that caused it. The same
 * holds for `JSON`, `Array`, `Number`, `String`, `TypeError` and `Promise`.
 *
 * Binding them here makes a cell that shadows an intrinsic cost exactly what a
 * REPL should charge for it — its own later code — and nothing the harness runs
 * on the cell's behalf. Nothing is refused, because nothing needs to be.
 */
const preludeIntrinsics = `  var keysOf = Object.keys
  var descriptorOf = Object.getOwnPropertyDescriptor
  var freezeValue = Object.freeze
  var prototypeOf = Object.getPrototypeOf
  var objectPrototype = Object.prototype
  var define = Object.defineProperty
  var isArray = Array.isArray
  var stringify = JSON.stringify
  var parse = JSON.parse
  var finite = Number.isFinite
  var render = String
  var Fault = TypeError
  var Deferred = Promise
  var argumentsOf = Array.prototype.slice
  var settleWith = Function.prototype.call.bind(Promise.prototype.then)`

/** The longest flow name `ctx.call` hands the host, in UTF-16 code units.
 * @private
 * @since 1.0.0-rc.24
 */
export const callFlowUnits = 1024

/**
 * The largest encoded `ctx.call` input the host copies out of the realm, in
 * UTF-16 code units. The realm refuses a larger one before the bridge, and the
 * bridge refuses it again unread.
 *
 * @private
 * @since 1.0.0-rc.24
 */
export const callInputUnits = 16 * 1024 * 1024

/** The largest encoded `at` option, a checkpoint handle, in UTF-16 code units.
 * @private
 * @since 1.0.0-rc.24
 */
export const callAtUnits = 64 * 1024

/**
 * The longest text of anything a cell threw that crosses the boundary: the
 * thrown string, an error's `name` and `message`, and its JSON description.
 *
 * @private
 * @since 1.0.0-rc.24
 */
export const raisedTextUnits = 64 * 1024

/** The largest panel probe reading the host copies out, in UTF-16 code units.
 * @private
 * @since 1.0.0-rc.24
 */
export const probeUnits = 4 * 1024 * 1024

/**
 * The realm-side helpers both preludes install.
 *
 * `encode` carries the label of what it is encoding so one validator serves
 * `ctx.call`, `ctx.done`, `ctx.park` and `ctx.justify` without any of them
 * having to describe its own refusal.
 */
const preludeHelpers = `${preludeIntrinsics}
  // List work goes through these rather than \`Array.prototype\`, which a cell
  // can rewrite: the catalog refresh and every \`ctx\` member run after cells.
  // The descriptor has no prototype, so no \`get\` a cell put on
  // \`Object.prototype\` turns it into an accessor.
  var append = function (list, item) {
    define(list, list.length, { __proto__: null, value: item, writable: true, enumerable: true, configurable: true })
  }
  var holds = function (list, item) {
    for (var index = 0; index < list.length; index++) if (list[index] === item) return true
    return false
  }
  var freeze = function (value) {
    if (value !== null && typeof value === "object") {
      var keys = keysOf(value)
      for (var index = 0; index < keys.length; index++) freeze(value[keys[index]])
      freezeValue(value)
    }
    return value
  }
  var encode = function (label, input) {
    var seen = []
    var visit = function (value) {
      if (value === null || typeof value === "string" || typeof value === "boolean") return
      if (typeof value === "number" && finite(value)) return
      if (typeof value !== "object") throw new Fault(label + " must be JSON-serializable")
      if (holds(seen, value)) throw new Fault(label + " must be JSON-serializable")
      var prototype = prototypeOf(value)
      if (!isArray(value) && prototype !== objectPrototype && prototype !== null) {
        throw new Fault(label + " must be JSON-serializable")
      }
      append(seen, value)
      var keys = keysOf(value)
      for (var index = 0; index < keys.length; index++) visit(value[keys[index]])
      seen.length = seen.length - 1
    }
    visit(input)
    return stringify(input)
  }
  // A success resolves the flow's value unwrapped, and an object or array value
  // also answers \`.ok\` as true. A failure resolves \`{ ok: false, error }\`, and
  // the guard models write against that is \`if (!result.ok)\`: on a bare
  // \`{ path, bytes }\` it read every success as a failure. On smithers.sh a
  // write the machine had made was answered "I couldn't write the file." by a
  // cell that went on to \`ctx.done\` on that guard (2026-10-25). The property is
  // not enumerable, so printing, JSON, spreading and the panel see the value as
  // the flow answered it; a value that has its own \`ok\` keeps it.
  var succeeded = function (value) {
    if (value !== null && typeof value === "object" && descriptorOf(value, "ok") === undefined) {
      define(value, "ok", { __proto__: null, value: true, writable: true, enumerable: false, configurable: true })
    }
    return value
  }
  // The host settles a call with JSON text and nothing else: a primitive string
  // has no \`then\` for promise resolution to consult, so nothing a cell put on
  // \`Object.prototype\` runs while the host settles. The text is decoded here,
  // in the cell's own continuation and under its budget, with the parser held
  // from before any cell ran. \`parse\` defines every member as an own data
  // property, so the reads below reach no accessor a cell wrote either.
  var settleEnvelope = function (reply) {
    var settled = parse(reply)
    // A failed call RESOLVES with the failure envelope; only teardown throws.
    // See Cell.callFailure for why.
    if (settled.ok) return succeeded(settled.value)
    if (settled.aborted) throw new Error(settled.failure.error.message)
    return settled.failure
  }
  var dispatch = function (flow, input, at, declared) {
    // Refused here, before the bridge: the host copies none of an oversized
    // payload, and the cell is told which bound it crossed.
    if (flow.length > ${callFlowUnits} || input.length > ${callInputUnits} || at.length > ${callAtUnits}) {
      return Deferred.reject(new Fault(
        "ctx.call accepts a flow name of at most ${callFlowUnits}, an encoded input of at most ${callInputUnits} and an encoded at of at most ${callAtUnits} UTF-16 code units; pass a smaller value"
      ))
    }
    return settleWith(bridge(flow, input, at, declared ? "declared" : ""), settleEnvelope)
  }
  // Whether a call is the run's own check: rule 7 has a cell keep it as
  // \`verification = { flow, input }\` and reuse it unchanged, so the call that
  // passes that very input object to that flow is the check, and nothing else
  // is (#3994). Read through descriptors, so no accessor a cell wrote runs here.
  var declaredCheck = function (flow, input) {
    var held = descriptorOf(globalThis, "verification")
    if (held === undefined || !("value" in held)) return false
    var declared = held.value
    if (declared === null || typeof declared !== "object") return false
    var named = descriptorOf(declared, "flow")
    var asked = descriptorOf(declared, "input")
    return named !== undefined && "value" in named && named.value === flow &&
      asked !== undefined && "value" in asked && asked.value === input
  }
  // The at option is whatever the cell wrote, so it is encoded defensively
  // rather than strictly: a value JSON cannot hold travels as null and the
  // boundary answers it as an ordinary invalid_input, instead of throwing out
  // of a cell that has already paid for the calls before this line.
  var encodeAt = function (value) {
    try { return encode("ctx.call at", value === undefined ? null : value) } catch (error) { return "null" }
  }`

/**
 * The handle `ctx.base` is bound to, rendered into both preludes as data.
 *
 * It is a constant rather than something the host mints, because the run's
 * opening tree is not a thing anybody has to decide to keep: the host either
 * recorded one or it did not, and a call against this id says which by
 * succeeding or by answering `checkpoint_unavailable`.
 */
const baseHandle = Cell.checkpoint(Cell.baseCheckpoint)

/**
 * The name a queued mint carries, so an overrun reads as what it was.
 *
 * Nothing resolves it: a checkpoint is not a flow, it is not in the catalog,
 * and no capability gates it. See `Sandbox` `Minter`.
 *
 * @private
 * @since 1.0.0-rc.24
 */
export const checkpointFlow = "checkpoint"

/** Reads the `at` the realm encoded; the empty string is "the cell passed none".
 * @private
 * @since 1.0.0-rc.24
 */
export const decodedAt = (encoded: string): Schema.Json | undefined =>
  encoded === "" ? undefined : Schema.decodeUnknownSync(Schema.Json)(JSON.parse(encoded))

/**
 * The `ctx.call`, `ctx.checkpoint` and `ctx.base` members. `guard` is the one
 * line the REPL mode adds: nothing in the filing mode can end a run part-way
 * through a cell, because there the run ends by returning.
 */
const preludeCall = (guard: string): string =>
  `    call: function (flow, input, options) {
      if (typeof flow !== "string") return Deferred.reject(new Fault("ctx.call expects a flow name as its first argument"))
${guard}      var encoded = encode("ctx.call input", input === undefined ? null : input)
      var declared = declaredCheck(flow, input)
      var at = options === null || typeof options !== "object" ? undefined : options.at
      // Encoding input and reading options can execute cell accessors. Recheck
      // the seal at the dispatch boundary after those accessors have returned.
      var send = function (encodedAt) {
${guard}        return dispatch(flow, encoded, encodedAt, declared)
      }
      if (at === undefined) return send("")
      // A handle the cell never awaited is a promise, and that spelling is the
      // one the ruling wrote: \`const cp = ctx.checkpoint()\`. The pin lands where
      // that line is, because the queue settles in issue order, so awaiting the
      // handle later cannot move the tree it names. Both spellings are accepted.
      if (at !== null && typeof at === "object" && typeof at.then === "function") {
        return at.then(function (resolved) { return send(encodeAt(resolved)) })
      }
      return send(encodeAt(at))
    },
    checkpoint: function () {
${guard}      return settleWith(pin(), settleEnvelope)
    },
    base: freeze(parse(${JSON.stringify(JSON.stringify(baseHandle))})),`

/**
 * What a `ctx.call` issued after `ctx.done` or `ctx.park` resolves with.
 *
 * A completion takes effect where it is called, so the calls a cell would have
 * made after it do not run. They fail the way every other refused call fails —
 * soft, with a code and a hint — because rule 3 promises a cell that a call
 * resolves rather than throws, and a completion is not the place to break that
 * promise: the guard shape the contract teaches puts `ctx.done` in the middle of
 * a cell, and a throw there would discard the rest of a frame that had already
 * finished the run.
 */
const sealedCall = Cell.callFailure(
  refusal(
    "run_completed",
    "This run was already completed: an earlier line of this cell called ctx.done or ctx.park, which takes effect where it is called, so no further flow call is dispatched."
  )
)

/**
 * The prelude a persistent realm is opened with.
 *
 * It removes the two sources of nondeterminism QuickJS ships with, `Date` and
 * `Math.random`. The raw host bridge is captured in a closure and then deleted
 * from the global object, so a cell cannot reach the unwrapped boundary and
 * hand it unencoded values.
 *
 * It differs from the per-cell prelude the filing surface used in exactly the
 * two ways the persistent realm
 * differs: `ctx.state` is gone, because the realm is the memory, and three new
 * members plus `console` are installed, because a script cannot `return`.
 *
 * `console.log` renders each argument on the host side — a string as itself,
 * structures through the print channel — so a structured value reaches the next model
 * turn as the value it is rather than as `[object Object]`. A value JSON cannot
 * walk at all, a cycle above all, is the one case where that promise cannot be
 * kept, so it is named instead: the kind, the reason, and the fact that the
 * value is still bound. `String(value)` there would print the exact bytes this
 * channel exists to abolish.
 *
 * Both are installed as non-writable, non-configurable own properties, which the
 * per-cell prelude never needed to do. There, a cell that declared `ctx` shadowed
 * the name inside its own async wrapper and the next cell was handed a fresh
 * realm. Here the wrapper is gone and `CellValidation.normalize` rewrites a
 * top-level `const` to `var`, so the same declaration would assign over the run's
 * only host binding and every later cell would die on
 * `TypeError: not a function` — with `ctx` inside the panel's baseline, so
 * nothing would even name what went missing. A `var` declaration over a
 * non-writable global is a silent no-op in sloppy mode, which is a failure the
 * run survives. `CellValidation` refuses the declaration in-frame as well, so
 * the model is told rather than left to wonder.
 *
 * @private
 * @since 1.0.0-rc.24
 */
export const replPrelude = (catalog: string, task: string): string =>
  `(function () {
  var bridge = globalThis.__call
  var pin = globalThis.__checkpoint
  var print = globalThis.__print
  var intent = globalThis.__intent
${preludeHelpers}
  delete globalThis.__call
  delete globalThis.__checkpoint
  delete globalThis.__print
  delete globalThis.__intent
${QuickJSLifecycle.prelude([])}
  // Removed for the same reason as the two above: it makes the realm answer a
  // question dishonestly. Every reading the panel probe takes goes through the
  // intrinsics captured before any cell ran, and every property comes off its
  // own descriptor, so a cell can neither rebind reflection nor hide weight
  // behind a getter. Neither defence survives a value that IS the trap: a proxy
  // answers \`getOwnPropertyNames\` from its handler, so one wrapping a
  // megabyte-wide target weighs as an empty object while the realm holds the
  // target alive, and the run's only ceiling over string data reads zero for it.
  // No reading of a proxy can be trusted — any number it reports is a number the
  // handler chose — and nothing else in this realm can construct one, so the
  // constructor goes rather than the accounting. \`Reflect\` stays: it offers no
  // way to make a proxy and the probe does not read through it.
  // The seal: once this frame has said how the run ends, it has ended, and the
  // calls a cell would have made after that line are not dispatched. It lives
  // here rather than on the host because ctx.call has to answer synchronously,
  // and it is cleared per frame by the function this prelude returns — a park
  // whose reason is refused is asked again inside the same frame, and a realm
  // still sealed from the refused attempt would answer that retry with nothing.
  var catalog = freeze(parse(${JSON.stringify(catalog)}))
  var sealed = null
  var sealedEnvelope = freeze(parse(${JSON.stringify(JSON.stringify(sealedCall))}))
  var unprintable = function (value, error) {
    var kind = isArray(value) ? "array" : typeof value
    var why = error !== null && typeof error === "object" && error.message ? error.message : render(error)
    return "[unprintable " + kind + ": " + why + " — the value is still bound, so print the part of it you need]"
  }
  var show = function (values) {
    var parts = []
    for (var index = 0; index < values.length; index++) {
      var value = values[index]
      // Refuse large strings before constructing their serialized wrapper.
      // An empty bridge call counts the omitted statement without copying it.
      if (typeof value === "string" && value.length > ${Sandbox.printRetainedBytes}) return print()
      if (typeof value === "string") append(parts, { text: value })
      else if (value === undefined) append(parts, { text: "undefined" })
      else {
        var encoded = null
        var refused = false
        try { encoded = stringify(value) } catch (error) { refused = true; append(parts, { text: unprintable(value, error) }) }
        // JSON answers \`undefined\` rather than throwing for a value it has no
        // notation for at all — a function, a symbol — and those read best as
        // themselves. It throws only for a value it cannot walk, and that is
        // the one case where naming the reason beats printing "[object Object]".
        if (encoded !== undefined && encoded !== null && encoded.length > ${Sandbox.printRetainedBytes}) return print()
        if (!refused) append(parts, encoded === undefined ? { text: render(value) } : { json: parse(encoded) })
      }
    }
    print(stringify(parts))
  }
  var line = function () { show(argumentsOf.call(arguments)) }
  var submitIntent = function (kind, payload) {
    if (intent(kind, payload) === false) {
      throw new Fault("The intent payload exceeds ${intentPayloadUnits} UTF-16 code units; pass a smaller value")
    }
  }
  var host = function (name, value) {
    define(globalThis, name, { value: value, writable: false, enumerable: true, configurable: false })
  }
  host("console", freezeValue({ log: line, info: line, warn: line, error: line }))
  host("ctx", freezeValue({
${preludeCall(`      if (sealed !== null) return Deferred.resolve(sealed)\n`)}
    task: ${JSON.stringify(task)},
    get flows() { return catalog },
    done: function (output) {
      if (sealed !== null) return
      if (arguments.length === 0) {
        throw new Fault("ctx.done(output) takes the run's answer; call it with the value the task asked for")
      }
      var encoded = encode("ctx.done output", output === undefined ? null : output)
      submitIntent("done", encoded)
      sealed = sealedEnvelope
    },
    park: function (reason, message) {
      if (sealed !== null) return
      var encoded = encode("ctx.park message", { reason: reason === undefined ? null : reason, message: message === undefined ? "" : message })
      submitIntent("park", encoded)
      sealed = sealedEnvelope
    },
    justify: function (text) { submitIntent("justify", encode("ctx.justify text", text === undefined ? "" : text)) }
  }))
  // Handed back to the host, which calls it as each frame opens. See the seal
  // above for why the clearing is per frame rather than per run.
  return function (nextCatalog) {
    sealed = null
    if (nextCatalog !== undefined) catalog = freeze(parse(nextCatalog))
  }
})()`

const Catalog = Schema.Record(Schema.String, Cell.FlowProjection)

/** Encode the frozen catalog as plain JSON.
 * @private
 * @since 1.0.0-rc.24
 */
export const catalogOf = (flows: Readonly<Record<string, Cell.FlowProjection>>): string => {
  const encoded = Schema.encodeSync(Catalog)(flows)
  const normalized = Object.fromEntries(
    Object.entries(encoded).map(([name, projection]) => [
      name,
      Object.fromEntries(
        Object.entries(projection).flatMap(([field, value]) =>
          Option.isOption(value)
            ? Option.isSome(value) ? [[field, value.value]] : []
            : [[field, value]]
        )
      )
    ])
  )
  return JSON.stringify(normalized)
}

/** Reject a frame that exhausted its clock.
 * @private
 * @since 1.0.0-rc.24
 */
export const timeLimitExceeded = (timeMs: number): Cell.Rejected =>
  new Cell.Rejected({
    code: "limit_exceeded",
    message: `This cell exceeded its wall-clock limit of ${timeMs} milliseconds`
  })

/**
 * The reasons `ctx.park` may name, as the transition schema declares them.
 *
 * Checked on the host rather than inside the realm so a wrong one settles the
 * frame as an `invalid_transition` the next frame is asked to fix, instead of as
 * a throw that reads like a bug in the cell's own logic.
 */
const parkReasons = ["waiting-input", "waiting-event", "waiting-quota"] as const

/** Encoded intent units, preserving half-megabyte answers while bounding host copies.
 * @private
 * @since 1.0.0-rc.24
 */
export const intentPayloadUnits = 1024 * 1024

/** What `ctx.done` or `ctx.park` recorded, before the reason is judged.
 * @private
 * @since 1.0.0-rc.24
 */
export type Recorded =
  | { readonly kind: "done"; readonly output: string; readonly value: Schema.Json }
  | { readonly kind: "park"; readonly reason: Schema.Json; readonly message: string }

/** Decode a parking request.
 * @private
 * @since 1.0.0-rc.24
 */
export const parkPayload = Schema.decodeUnknownSync(
  Schema.Struct({ reason: Schema.Json, message: Schema.Json })
)

const printParts = Schema.decodeUnknownSync(
  Schema.Array(
    Schema.Union([
      Schema.Struct({ text: Schema.String }),
      Schema.Struct({ json: Schema.Json })
    ])
  )
)

/**
 * Renders one `console.log` call as the statement it contributes.
 *
 * The statement is *not* bounded here beyond what the host is willing to hold:
 * a frame's statements share one budget and the share each one gets is not known
 * until the frame closes, so the reduction happens there. What happens here is
 * the reduction the host needs for itself — a value larger than a whole frame's
 * budget can never be shown whole, so only its two ends are kept, and the size
 * it had is carried beside them so the notice at frame close names the original.
 *
 * The two ends are cut through `elide`, which will not split a surrogate pair.
 * They are joined with nothing between them, so a head ending in the first half
 * of a pair and a tail starting with the second half would fuse into a character
 * the cell never printed.
 *
 * @private
 * @since 1.0.0-rc.24
 */
export const printed = (encoded: string): printChannel.Statement => {
  const parts = printParts(JSON.parse(encoded))
  const rendered = parts.map((part) => "text" in part ? part.text : printChannel.render(part.json))
  // A multi-line argument gets its own lines; short neighbours stay space-joined.
  const whole = rendered.reduce(
    (joined, part, index) =>
      index === 0 ? part : joined + (part.includes("\n") || rendered[index - 1]!.includes("\n") ? "\n" : " ") + part,
    ""
  )
  const wholeBytes = bytes.size(whole)
  if (wholeBytes <= Sandbox.printFrameBytes) return { text: whole, bytes: wholeBytes }
  const edge = Math.floor(Sandbox.printFrameBytes / 2)
  return {
    text: `${elide.headSlice(whole, edge)}${elide.tailSlice(whole, edge)}`,
    bytes: wholeBytes
  }
}

/**
 * The transition a REPL frame settled, or the reason it settled none.
 *
 * @private
 * @since 1.0.0-rc.24
 */
export const replOutcome = (recorded: Recorded | undefined, justification: string | undefined): Cell.Outcome => {
  if (recorded !== undefined && recorded.kind === "park") {
    const reason = parkReasons.find((candidate) => candidate === recorded.reason)
    if (reason === undefined) {
      return new Cell.Rejected({
        code: "invalid_transition",
        message: `ctx.park was called with reason ${
          JSON.stringify(recorded.reason)
        }. Call it as ctx.park(reason, message) with reason one of "waiting-input", "waiting-event" or "waiting-quota".`
      })
    }
    return new Cell.Settled({
      transition: Sandbox.replTransition({ _tag: "Park", reason, message: recorded.message }, justification)
    })
  }
  return new Cell.Settled({
    transition: Sandbox.replTransition(
      recorded === undefined ? undefined : { _tag: "Done", output: recorded.output, value: recorded.value },
      justification
    )
  })
}

/**
 * How many values one probe walks before it stops counting.
 *
 * The walk exists to find the string bytes a realm is holding, and strings are
 * few and large where they matter — a file a cell read, a suite's output. The
 * bound is what keeps a realm holding a million small objects from paying for a
 * traversal of all of them, and it doubles as the cycle guard: a graph that
 * points at itself spends the budget instead of the stack.
 */
const weighNodes = 200_000

/**
 * How deep one probe descends before it stops counting.
 *
 * A cell can bind a linked list, and the walk runs inside the realm on the
 * realm's own stack.
 */
const weighDepth = 32

/**
 * Builds the in-realm probe that reads the variables panel and the realm's weight.
 *
 * The source is evaluated **once**, when the realm opens, and answers the
 * function every later frame calls. That is the whole reason it is a factory:
 * the intrinsics the walk needs are read here, before any cell has run, and held
 * in the closure, so a cell that binds `Object` at its top level loses its own
 * reflection and not the panel that would have named the binding for it. Called
 * fresh each frame instead, the probe would read whatever `Object` a cell had
 * left behind, and the frame after the shadowing would report an empty realm.
 *
 * Captured intrinsics stop a cell rebinding reflection, and reading every named
 * property off its own descriptor stops a getter running. Neither stops a value
 * that IS the trap, which is why `replPrelude` deletes `Proxy`: a proxy answers
 * `getOwnPropertyNames` from its handler, so every number this walk could report
 * for one is a number the cell chose. The constructor goes rather than the
 * accounting, because there is no reading of a proxy the realm can be trusted to
 * take.
 *
 * The estimate covers array indices, enumerable own string-keyed properties,
 * Map keys and values, and Set values. It cannot see closure state, weak
 * collection entries, or other storage unreachable by those paths. Functions
 * have a fixed weight of 8 regardless of their scope. This supplements the
 * native allocator limit; it is not a hard bound on all retained memory.
 *
 * The returned function declares nothing on the global object and adds no name
 * of its own to the set it reports, because the host holds it as a handle rather
 * than as a global. Every value's *panel* line is measured cheaply — a string's
 * length, an array's length, an object's key count, a function's arity, a number
 * or boolean by value — because a panel that serialized every global would cost
 * the heap every frame, and the whole point of a realm is that the value is
 * still there under the name the panel prints.
 *
 * `bytes` is a second, separate reading and it exists because QuickJS's own
 * ceiling cannot supply it. Measured on the shipped variant: `str_count` and
 * `str_size` stay at zero for every construction a cell can reach — `repeat`,
 * `join`, and a string handed in by the host bridge alike — so
 * `runtime.setMemoryLimit` refuses one allocation larger than the whole ceiling
 * and never sees accumulation. A realm under a 128 MiB ceiling held 400 MiB of
 * live strings across forty frames and raised nothing while the host's resident
 * set grew by 385 MB. Under a per-cell realm that hole was bounded by one cell;
 * under a per-run realm it compounds for the life of the run, so the run budget
 * is measured here instead. See {@link openRealm}.
 *
 * @private
 * @since 1.0.0-rc.24
 */
export const panelProbe = (baseline: string): string =>
  `(function (ownNames, descriptorOf, define, keysOf, isArray, stringify, String, mapSize, mapEntries, mapNext, setSize, setValues, setNext, skip) {
  // Lists are grown, shrunk and searched without \`Array.prototype\`, which a
  // cell can rewrite to skip every name or drop every reading.
  var append = function (list, item) {
    define(list, list.length, { __proto__: null, value: item, writable: true, enumerable: true, configurable: true })
  }
  var skipped = function (name) {
    for (var index = 0; index < skip.length; index++) if (skip[index] === name) return true
    return false
  }
  return function () {
    var names = ownNames(globalThis)
    var out = []
    var total = 0
    var budget = ${weighNodes}
    var partial = false
    var partialRoot = null
    var partialBytes = 0
    // The ancestors of the value being weighed, and the whole of this walk's
    // repeat detection. A cycle is the one repeat that MUST be cut, because it
    // never ends, and an ancestor list cuts it at the cost of the depth ceiling
    // rather than of the whole graph. Two siblings that share one object are
    // counted twice, which over-states such a realm: a ceiling that errs toward
    // refusing is the safe direction. A Set or a WeakSet
    // would dedupe them properly and cannot be used here: allocating either
    // inside a realm that is at its heap ceiling, which is the realm this probe
    // exists to weigh, leaves the runtime unable to assert itself empty at
    // teardown and aborts the host process.
    var path = []
    var weigh = function (value, depth) {
      var kind = typeof value
      if (depth > ${weighDepth}) {
        partial = true
        return 0
      }
      if (budget <= 0) {
        partial = true
        return 0
      }
      budget = budget - 1
      // QuickJS uses one or two bytes per code unit. Its storage width is not
      // exposed to JavaScript, so use the conservative two-byte bound in O(1)
      // rather than scanning every string under the frame's interrupt budget.
      if (kind === "string") return 2 * value.length
      if (value === null || kind !== "object") return 8
      for (var up = 0; up < path.length; up++) if (path[up] === value) return 8
      append(path, value)
      var sum = 8
      // An array is walked by index so keysOf never allocates a second array as
      // long as the first. Each transient descriptor dies with its iteration,
      // and the same node budget that bounds the walk bounds that pressure.
      // Reading through the descriptor is load-bearing: an index accessor is
      // cell code, not data the memory probe may execute.
      if (isArray(value)) {
        var count = value.length
        for (var item = 0; item < count && !partial; item++) {
          var property = descriptorOf(value, String(item))
          // Holes and accessors consume a node just like a data slot. Never
          // invoke an accessor merely to account for its traversal cost.
          sum = sum + weigh(property !== undefined && "value" in property ? property.value : undefined, depth + 1)
        }
        // Enumerate extras without allocating an array of all the indices.
        // Descriptors exclude inherited properties and never invoke accessors.
        for (var key in value) {
          if (partial) break
          var numeric = +key
          if (numeric >= 0 && numeric < count && numeric % 1 === 0 && String(numeric) === key) continue
          var property = descriptorOf(value, key)
          if (property === undefined) continue
          sum = sum + 2 * key.length
          sum = sum + weigh("value" in property ? property.value : undefined, depth + 1)
        }
        path.length = path.length - 1
        return sum
      }
      // Collection entries live in internal slots, not own properties. Use
      // captured native methods for both branding and iteration: instanceof,
      // Symbol.iterator, and methods read from the value are cell-controlled.
      // Catch only a failed brand check, never an incomplete entry traversal.
      var isMap = false
      var isSet = false
      try {
        mapSize(value)
        isMap = true
      } catch (error) {
        try { setSize(value); isSet = true } catch (error) {}
      }
      if (isMap || isSet) {
        // Iterator allocation can exhaust the heap too. Let that failure reach
        // the outer catch so the reading is partial rather than empty.
        var iterator = isMap ? mapEntries(value) : setValues(value)
        while (!partial) {
          var entry = isMap ? mapNext(iterator) : setNext(iterator)
          if (entry.done) break
          if (isMap) {
            sum = sum + weigh(entry.value[0], depth + 1)
            sum = sum + weigh(entry.value[1], depth + 1)
          } else sum = sum + weigh(entry.value, depth + 1)
        }
      }
      var keys = keysOf(value)
      for (var key = 0; key < keys.length && !partial; key++) {
        var property = descriptorOf(value, keys[key])
        sum = sum + 2 * keys[key].length
        if (property === undefined || !("value" in property)) sum = sum + 8
        else sum = sum + weigh(property.value, depth + 1)
      }
      path.length = path.length - 1
      return sum
    }
    var dataProperty = function (value, name, fallbackValue) {
      var descriptor = descriptorOf(value, name)
      return descriptor !== undefined && "value" in descriptor ? descriptor.value : fallbackValue
    }
    for (var index = 0; index < names.length; index++) {
      var name = names[index]
      if (skipped(name)) continue
      var before = total
      try {
        var descriptor = descriptorOf(globalThis, name)
        if (descriptor === undefined || !("value" in descriptor)) {
          total = total + 8
          append(out, { name: name, type: descriptor === undefined ? "unreadable" : "accessor", size: "", bytes: 8 })
          continue
        }
        var value = descriptor.value
        var kind = typeof value
        var bytes = weigh(value, 0)
        total = total + bytes
        if (value === null) append(out, { name: name, type: "null", size: "", bytes: bytes })
        else if (kind === "undefined") append(out, { name: name, type: "unset", size: "", bytes: bytes })
        else if (kind === "string") append(out, { name: name, type: "string", size: value.length + " chars", bytes: bytes })
        else if (kind === "function") append(out, { name: name, type: "function", size: "arity " + dataProperty(value, "length", 0), bytes: bytes })
        else if (isArray(value)) append(out, { name: name, type: "array", size: dataProperty(value, "length", 0) + " items", bytes: bytes })
        else if (kind === "object") append(out, { name: name, type: "object", size: keysOf(value).length + " keys", bytes: bytes })
        else append(out, { name: name, type: kind, size: String(value), bytes: bytes })
        if (partial) {
          partialRoot = name
          partialBytes = bytes
          break
        }
      } catch (error) {
        // A name the probe cannot read at all: a proxy that refuses reflection,
        // or a realm so large that walking it is itself what runs out of heap.
        // Either way this reading is a floor and not a total, so it is reported
        // as partial rather than weighed at nothing. No accessor is invoked to
        // get here: every property read above goes through its own descriptor.
        total = before + 8
        append(out, { name: name, type: "unreadable", size: "", bytes: 8 })
        partial = true
        partialRoot = name
        partialBytes = 8
        break
      }
    }
    return stringify(partialRoot === null
      ? { names: out, bytes: total, partial: false }
      : { names: out, bytes: total, partial: true, partialRoot: partialRoot, partialBytes: partialBytes })
  }
})(
  Object.getOwnPropertyNames,
  Object.getOwnPropertyDescriptor,
  Object.defineProperty,
  Object.keys,
  Array.isArray,
  JSON.stringify,
  String,
  Function.prototype.call.bind(Object.getOwnPropertyDescriptor(Map.prototype, "size").get),
  Function.prototype.call.bind(Map.prototype.entries),
  Function.prototype.call.bind(Object.getPrototypeOf(new Map().entries()).next),
  Function.prototype.call.bind(Object.getOwnPropertyDescriptor(Set.prototype, "size").get),
  Function.prototype.call.bind(Set.prototype.values),
  Function.prototype.call.bind(Object.getPrototypeOf(new Set().values()).next),
  JSON.parse(${baseline})
)`

/** One name as the probe reports it, before the panel drops the weight.
 * @private
 * @since 1.0.0-rc.24
 */
export const Weighed = Schema.Struct({
  name: Schema.String,
  type: Schema.String,
  size: Schema.String,
  bytes: Schema.Number
})

const ProbeReading = {
  names: Schema.Array(Weighed),
  bytes: Schema.Number
} as const

/** Decode a bounded reading of retained bindings.
 * @private
 * @since 1.0.0-rc.24
 */
export const decodeProbe = Schema.decodeUnknownSync(
  Schema.Union([
    Schema.Struct({ ...ProbeReading, partial: Schema.Literal(false) }),
    Schema.Struct({
      ...ProbeReading,
      partial: Schema.Literal(true),
      partialRoot: Schema.String,
      partialBytes: Schema.Number
    })
  ])
)

/**
 * States the run's memory ceiling in the terms the realm can act on.
 *
 * Written for the model, because the model is who reads it: the total, the
 * ceiling, and the three heaviest names. The refusal persists: admitting an
 * arbitrary recovery cell would also admit further allocations. The caller
 * must close the realm to release its resources.
 *
 * @private
 * @since 1.0.0-rc.24
 */
export const overBudget = (
  held: number,
  ceiling: number,
  weighed: ReadonlyArray<typeof Weighed.Type>
): Cell.Rejected => {
  const heaviest = [...weighed]
    .sort((left, right) => right.bytes - left.bytes)
    .slice(0, 3)
    .map((entry) => `${entry.name} (${entry.bytes})`)
  return new Cell.Rejected({
    code: "limit_exceeded",
    reason: "memory",
    message: `The names this realm holds weigh ${held} bytes, over this run's ceiling of ${ceiling}. ` +
      `Largest names: ${heaviest.join(", ")}. Nothing ran this frame. Close this realm to release its memory; ` +
      "further frames in this realm are refused."
  })
}

/**
 * States a reading the probe could not finish, in the same terms as one it could.
 *
 * A walk that ran out of node budget, out of depth, or out of heap stopped
 * somewhere inside one name, so what it counted is a floor and not a total. The
 * honest reading of a floor is "at least this much", and a ceiling that cannot
 * be shown to be respected is a ceiling that is spent: the frame is refused
 * exactly as an over-budget one is. Failing the other
 * way is what let a realm holding eleven megabytes of string sit under a four
 * megabyte ceiling, because the budget ran out before the string was reached.
 *
 * The name is rendered the way {@link overBudget} renders one, so a model that
 * has read one refusal can act on the other without learning a second shape.
 * A partial reading is as permanent as an over-budget one, since nothing runs
 * to change the names, so it carries the same `"memory"` reason. A probe that
 * did not run at all passes no reason: the next frame retries it under a fresh
 * budget.
 *
 * @private
 * @since 1.0.0-rc.24
 */
export const tooLargeToWeigh = (
  held: number,
  ceiling: number,
  root: string,
  bytes: number,
  reason?: "memory"
): Cell.Rejected =>
  new Cell.Rejected({
    code: "limit_exceeded",
    ...(reason === undefined ? {} : { reason }),
    message: `This realm is too large to measure: weighing it stopped inside ${root} (${bytes}) before it finished, ` +
      `so the ${held} bytes counted are a floor and not a total, and this run's ceiling of ${ceiling} is treated as spent. ` +
      "Nothing ran this frame. Further frames require a complete reading within the ceiling. " +
      "Close this realm to release its memory."
  })
