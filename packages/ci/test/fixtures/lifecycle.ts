import fixture from "./lifecycle.json" with { type: "json" }

// The generator breaks long numeric lists into lines for review. Each model specifies
// the order of its observations and the meaning of the numbers.
const decode = (rows: ReadonlyArray<string>) => rows.join(" ").split(" ").map(Number)
export default {
  activity: decode(fixture.activity),
  framing: decode(fixture.framing),
  live: decode(fixture.live),
  mcp: decode(fixture.mcp),
  policy: decode(fixture.policy),
  progress: decode(fixture.progress),
  recovery: decode(fixture.recovery),
  reporting: decode(fixture.reporting),
  retries: decode(fixture.retries),
  savedworker: decode(fixture.savedworker),
  stall: decode(fixture.stall),
  summary: decode(fixture.summary),
  worker: decode(fixture.worker),
  worktree: decode(fixture.worktree)
}
