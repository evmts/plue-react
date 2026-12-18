import fixture from "./billing.json" with { type: "json" }

// The generator breaks long numeric lists into lines for review. Each model specifies
// the order of its observations and the meaning of the numbers.
const decode = (rows: ReadonlyArray<string>) => rows.join(" ").split(" ").map(Number)

export default {
  pricing: decode(fixture.pricing),
  billingledger: decode(fixture.billingledger),
}
