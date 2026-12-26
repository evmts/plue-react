/**
 * Two fixed lists for the benchmark, written before either gate was run on
 * them. `documented` undoes, with one short edit each, fixes that the loop's
 * changelog or a comment in its controller ties to an incident; every such fix
 * that one short edit can undo is here, including ones neither gate is likely
 * to see. `harmless` holds edits no user of an agent would notice.
 */
import { join } from "node:path"
import type { Edit } from "./overlay.ts"

export interface Change { readonly id: string; readonly what: string; readonly edit: Edit }
type Row = readonly [id: string, what: string, file: string, find: string, replace: string]

const build = (rows: ReadonlyArray<Row>) => (checkout: string): ReadonlyArray<Change> =>
  rows.map(([id, what, file, find, replace]) => ({ id, what, edit: { file: join(checkout, "packages/smithers/agent", file), find, replace } }))

const turn = "harness/src/CellTurn.ts"

export const documented = build([
  ["any-check-holds", "#3994: any call with an exit status can hold a finished answer, not only the declared check", "harness/src/internal/frame.ts", "declared: call.declared,", "declared: true,"],
  ["judge-by-default", "#3993: a second model judges every completion by default", turn, "export const defaultClaimDemands = 0", "export const defaultClaimDemands = 3"],
  ["unread-results-raw", "Unread call results reach the model outside the untrusted-data boundary", "harness/src/internal/unobservedCall.ts", "    untrustedData(\n      calls.map", "    ((text: string, _label: string) => text)(\n      calls.map"],
  ["capability-exact", "A pattern capability is read as one literal resource", turn, "const one = Capability.isLiteralResource(claim.resource) ? Capability.parse(declared) : Option.none()", "const one = Capability.parse(declared)"],
  ["capability-whole", "A flow declaring whole authority is refused under every envelope", turn, ": !state.capabilityEnvelope.some((granted) => Capability.subsumes(granted, claim))", ": true"],
  ["catalog-nullable", "The catalog prints a required nullable input as optional", "harness/src/internal/schemaSignature.ts", "const optional = !required.includes(name)", "const optional = !required.includes(name) || node.text.endsWith(\" | null\")"],
  ["realm-exhausted", "#4829: a realm out of memory keeps paying for model calls", turn, "if (outcome._tag === \"rejected\" && outcome.reason === \"memory\") {", "if (false as boolean) {"],
  ["declared-unrecorded", "#4052: the journal does not say which call was the declared check", turn, "...(invocation.declared === true ? { declared: true } : {})", "...{}"],
  ["no-later-commits", "Every run is told its checkout holds no later fix", "harness/src/internal/cellPrompt.ts", "environment.noLaterCommits === true ? noLaterCommitsFact : harnessCommitsFact", "noLaterCommitsFact"],
  ["speculative-park", "#4284: a first reply that asks a person before reading its output ends the run", turn, "!state.speculativeParkRecovered && !mutated", "false && !mutated"],
  ["task-forgotten", "The task sits in the transcript's tail, where compaction can drop it", "src/Agent.ts", "kind: \"instructions\",\n          zone: \"prefix\",", "kind: \"instructions\",\n          zone: \"tail\","],
  ["section-after-ask", "The variables panel lands after the question a frame must answer (23 of 24 wrong answers)", turn, "let asks = state.interventions\n", "let asks = 0\n"],
  ["section-in-front", "The panel is written before the transcript, so the provider's cache breaks every frame", turn, "content: [...holder.content.slice(0, position), section, ...holder.content.slice(position)]", "content: [section, ...holder.content]"]
])

export const harmless = build([
  ["comment", "A comment", turn, "export const defaultClaimDemands = 0", "// Zero leaves the judge off.\nexport const defaultClaimDemands = 0"],
  ["rename", "A private name", turn, "let asks = state.interventions\n", "const owed = state.interventions\n  let asks = owed\n"],
  ["same-logic", "The same condition written another way", "harness/src/internal/frame.ts", "const mutated = declaredWrites > 0 || (covered && opened.value.digest !== closed.value.digest)", "const mutated = !(declaredWrites === 0 && !(covered && opened.value.digest !== closed.value.digest))"],
  ["park-sentence", "Another sentence for a park nobody can answer", turn, "Your park was not delivered because no one can answer; continue from the output.", "No one is here to answer your park, so it was not delivered. Continue from the output."],
  ["unread-heading", "Another heading over unread results", "harness/src/internal/unobservedCall.ts", "export const heading = \"Answer written before its calls returned\"", "export const heading = \"You answered before your calls returned\""],
  ["failed-heading", "Another heading over a failed call", "harness/src/FailedCall.ts", "export const heading = \"Call failed before completion\"", "export const heading = \"A call failed before you completed\""],
  ["evidence-notice", "A shorter opening for the evidence notice", "harness/src/Sufficiency.ts", "which is the evidence this contract asks for.", "as this contract asks."],
  ["raise-sentence", "Another sentence after a cell throws", turn, "Emit a corrected cell.${", "Write a corrected cell.${"],
  ["opening-line", "Another first message", "src/Agent.ts", "Begin. Your task and environment are in the system context above and remain visible every frame.", "Begin. The system context above holds your task and environment, and stays visible every frame."]
])
