import fixture from "./cloud_sessions.json" with { type: "json" }

// The generator breaks long numeric lists into lines for review. Each model specifies
// the order of its observations and the meaning of the numbers.
const decode = (rows: ReadonlyArray<string>) => rows.join(" ").split(" ").map(Number)

export default {
  sessionlifecycle: decode(fixture.sessionlifecycle),
  hostedfencing: decode(fixture.hostedfencing),
}
