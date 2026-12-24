import { researchDefinitions } from "./research.mjs"

/**
 * A flow the editor can run, with its input limits and optional presentation.
 * @typedef {object} LiveDefinition
 * @property {string} id
 * @property {string} name
 * @property {string} label
 * @property {number} maxLength
 * @property {number} [requestLimit] Request size limit when it differs from maxLength.
 * @property {string} [sample]
 * @property {boolean} [film] Whether the shared video factory generates the source.
 * @property {boolean} [research] Whether this is a research workflow.
 */

/** @type {LiveDefinition[]} */
export const definitions = [
  {"id":"product-launch-video","name":"Product launch video","film":true,"label":"Product and captions (JSON)","maxLength":3500,"sample":"{\"product\":\"Folio\",\"captions\":[\"One inbox for every idea.\",\"Drop in a voice note.\",\"Find it by topic.\",\"Try it today.\"]}"},
  {"id":"feature-walkthrough-video","name":"Feature walkthrough video","film":true,"label":"Product and captions (JSON)","maxLength":3500,"sample":"{\"product\":\"Tempo\",\"captions\":[\"Make a shared playlist.\",\"Choose a collection.\",\"Add your favorite tracks.\",\"Invite a friend.\",\"Start listening together.\"]}"},
  {"id":"social-video","name":"Social video","film":true,"label":"Product and captions (JSON)","maxLength":3500,"sample":"{\"product\":\"Tempo\",\"captions\":[\"Find your sound.\",\"Mix a custom station.\",\"Play your mix.\"]}"},
  { id: "sidecar-shadow", name: "Sidecar shadow", label: "Paired input and scoring target (JSON)", maxLength: 7000,
    sample: "{\"input\":\" beta,alpha,beta \",\"expected\":\"alpha,beta\",\"primary\":{\"name\":\"current\",\"operation\":\"trim\"},\"shadow\":{\"name\":\"candidate\",\"operation\":\"tags\"}}" },
  { id: "launch-readiness", name: "Launch readiness", label: "Release candidate and check evidence (JSON)", maxLength: 7000,
    sample: "{\"revision\":\"a17c8f2\",\"audience\":\"self-hosted\",\"checks\":[{\"name\":\"ci\",\"revision\":\"a17c8f2\",\"state\":\"passed\"},{\"name\":\"install\",\"revision\":\"a17c8f2\",\"state\":\"failed\",\"owner\":\"Packaging\",\"detail\":\"CLI missing from archive\"},{\"name\":\"replay\",\"revision\":\"92d0e88\",\"state\":\"passed\"}]}" },
  { id: "work-overlap", name: "Work overlap", label: "Current task and nearby work (JSON)", maxLength: 7000,
    sample: "{\"current\":{\"id\":\"A\",\"repo\":\"team/editor\",\"goal\":\"Improve search\",\"files\":[\"search.ts\"],\"contracts\":[\"Query\"]},\"work\":[{\"id\":\"B\",\"owner\":\"Ada\",\"stage\":\"planned\",\"repo\":\"team/editor\",\"goal\":\"Add filters\",\"files\":[\"search.ts\"]},{\"id\":\"C\",\"owner\":\"Bo\",\"stage\":\"active\",\"repo\":\"team/api\",\"goal\":\"Change query\",\"contracts\":[\"Query\"]}]}" },
  { id: "active-projects", name: "Classify active projects", label: "Repository inventory and activity window (JSON)", maxLength: 7000,
    sample: "{\"days\":90,\"projects\":[{\"id\":\"1\",\"repo\":\"team/cli\",\"owner\":\"tools\",\"fork\":true,\"humanDays\":12},{\"id\":\"2\",\"repo\":\"team/sdk\",\"owner\":\"api\",\"supported\":true,\"humanDays\":230},{\"id\":\"3\",\"repo\":\"team/site\",\"archived\":true}]}" },
  { id: "vibelang-dialect", name: "VibeLang dialect lab", label: "Effect aliases and measured token pairs (JSON)", maxLength: 7000,
    sample: "{\"source\":\"export type Load = Effect.Effect<User, Failure, Store>\\nexport type Save = Effect.Effect<Record, Failure, Store>\",\"model\":\"example\",\"tokenizer\":\"sample\",\"setupTokens\":40,\"pairs\":[{\"id\":\"one\",\"split\":\"train\",\"before\":180,\"after\":140,\"equivalent\":true},{\"id\":\"two\",\"split\":\"holdout\",\"before\":160,\"after\":130,\"equivalent\":true}]}" },
  { id: "wait-for-signal", name: "Wait for signal", label: "Event topic", maxLength: 64, requestLimit: 4096,
    sample: "build.ready" },
  { id: "human-task", name: "Human task", label: "Issue to triage", maxLength: 480, requestLimit: 4096,
    sample: "Investigate checkout delays" },
  { id: "human-approval", name: "Human approval", label: "Proposed note", maxLength: 480, requestLimit: 4096,
    sample: "Friday release notes are ready for review." },
  { id: "simple-workflow", name: "Simple workflow", label: "Name", maxLength: 256 },
  { id: "race-first-to-settle", name: "Race (first to settle)", label: "Text to compress", maxLength: 1024 },
  { id: "hedging-first-to-succeed", name: "Hedging (first to succeed)", label: "Base64 archive", maxLength: 4608,
    sample: "C0pNzi9LLUpNUUgrys9VKEosV0hJTctJLEnVAwA=" },
  { id: "quorum-k-of-n-join", name: "Quorum (k-of-n join)", label: "Latency samples (ms)", maxLength: 4096,
    sample: '{"limitMs":100,"A":[120,80,90],"B":[60,50,75],"C":[90,87,82]}' },
  { id: "sequence", name: "Sequence", label: "Comma-separated tags", maxLength: 2048,
    sample: "  Flows, C++, flows, R&D" },
  { id: "parallel", name: "Parallel", label: "Three UTF-8 strings (JSON)", maxLength: 2048,
    sample: "{\"A\":\"alpha\",\"B\":\"bravo\",\"C\":\"charlie\"}" },
  { id: "branch", name: "Branch", label: "Publication date (YYYY-MM-DD)", maxLength: 2048,
    sample: "2028-02-29" },
  { id: "loop", name: "Loop", label: "Draft and word limit (JSON)", maxLength: 2048,
    sample: "{\"draft\":\"We really just need clearer notes.\",\"limit\":4}" },
  { id: "task", name: "Task", label: "Hex color (#RRGGBB)", maxLength: 32,
    sample: "#4B73FF" },
  { id: "optional-step", name: "Optional step", label: "Text or JSON", maxLength: 2048,
    sample: "{\"name\":\"Ada\",\"active\":true}" },
  { id: "try-catch-finally", name: "Try / Catch / Finally", label: "Percent-encoded text", maxLength: 2048,
    sample: "Caf%C3%A9%20%ZZ" },
  { id: "retry-with-backoff", name: "Retry with backoff", label: "Journal entry, attempt budget and deadline (JSON)", maxLength: 2048,
    sample: "{\"id\":\"r42\",\"entry\":\"Ready to deploy\",\"attempts\":4,\"deadlineMs\":1500}" },
  { id: "timeout-and-fallback", name: "Timeout and fallback", label: "Two texts and comparison deadline (JSON)", maxLength: 2048,
    sample: "{\"from\":\"The quick brown fox jumps over the lazy dog\",\"to\":\"The quick red fox jumps over the lazy dog\",\"deadlineMs\":1}" },
  { id: "subflow", name: "Subflow", label: "Article and reading speed (JSON)", maxLength: 2048,
    sample: "{\"child\":\"word-count\",\"text\":\"One small step for a new reader.\",\"wordsPerMinute\":120}" },
  { id: "continue-as-new", name: "Continue-as-new", label: "Shipments with IDs and unit counts (JSON)", maxLength: 2048,
    sample: "[{\"id\":\"A\",\"units\":8},{\"id\":\"B\",\"units\":4},{\"id\":\"A\",\"units\":8},{\"id\":\"C\",\"units\":2}]" },
  { id: "durable-timer", name: "Durable timer", label: "Reminder in seconds and message (JSON)", maxLength: 2048,
    sample: "{\"seconds\":1,\"message\":\"Take a break.\"}" },
  { id: "durable-memory", name: "Durable memory", label: "Notebook (docs, news or journal) and draft (JSON)", maxLength: 2048,
    sample: "{\"scope\":\"docs\",\"draft\":\"One step at a time.\"}" },
  { id: "idempotent-side-effects", name: "Idempotent side effects", label: "Bookmark ID, HTTPS URL and action (save or undo)", maxLength: 2048,
    sample: "{\"id\":\"guide\",\"url\":\"https://smithers.sh/\",\"action\":\"save\"}" },
  ...researchDefinitions
]

/**
 * Validate a request before dispatching it to the selected flow.
 * @param {string} id
 * @param {unknown} input
 */
export function liveRequest(id, input) {
  const item = definitions.find(entry => entry.id === id)
  if (!item || typeof input !== "string" || !input.trim() || input.length > (item.requestLimit ?? item.maxLength)) {
    throw new Error("Invalid flow or input.")
  }
  return { id, input: id === "simple-workflow" ? input.trim() : input }
}
