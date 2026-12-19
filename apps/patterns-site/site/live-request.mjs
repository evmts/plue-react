export const definitions = [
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
    sample: "{\"id\":\"guide\",\"url\":\"https://smithers.sh/\",\"action\":\"save\"}" }
]

export function liveRequest(id, input) {
  const item = definitions.find(entry => entry.id === id)
  if (!item || typeof input !== "string" || !input.trim() || input.length > (item.requestLimit ?? item.maxLength)) {
    throw new Error("Invalid flow or input.")
  }
  return { id, input: id === "simple-workflow" ? input.trim() : input }
}
