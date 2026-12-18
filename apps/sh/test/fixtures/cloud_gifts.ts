import fixture from "./cloud_gifts.json" with { type: "json" }

// The generator breaks long numeric lists into lines for review. Each model specifies
// the order of its observations and the meaning of the numbers.
const decode = (rows: ReadonlyArray<string>) => rows.join(" ").split(" ").map(Number)

export default {
  cost: decode(fixture.cost),
  cloudgifts: decode(fixture.cloudgifts)
}
