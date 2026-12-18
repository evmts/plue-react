import fixture from "./remote_cache.json" with { type: "json" }

// The generator breaks long numeric lists into lines for review. Each model specifies
// the order of its observations and the meaning of the numbers.
const decode = (rows: ReadonlyArray<string>) => rows.join(" ").split(" ").map(Number)

export default {
  remotecircuit: decode(fixture.remotecircuit),
  operationgroup: decode(fixture.operationgroup)
}
