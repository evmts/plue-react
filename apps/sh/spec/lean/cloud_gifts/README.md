# Cloud Gifts Formal Specification (Lean 4)

Formalizes the deferred 30-day sponsored gift state machine (`apps/sh/worker/cloud/Gifts.ts`),
cost ceiling and 20% spendable holdback arithmetic (`apps/sh/worker/cloud/Cost.ts`), and CI budget
reservation alignment (`apps/sh/worker/cloud/AgentCi.ts`).

## Verification

With Lean 4.32.0 installed:

```bash
cd apps/sh/spec/lean/cloud_gifts
lake build
node check.mjs
```

`check.mjs` compiles every module with `-DwarningAsError=true`, rejects any `sorry`, `admit`,
`axiom`, or `native_decide`, audits every theorem with `#print axioms` (permitting only `propext`,
`Classical.choice`, and `Quot.sound`), and verifies the SHA-256 reference vector fixture at
`apps/sh/test/fixtures/cloud_gifts.json`.

To regenerate the fixture after an intentional spec change:

```bash
node apps/sh/spec/lean/cloud_gifts/check.mjs --write
```

| Model      | Verified safety properties                                                                                                                  |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Cost       | 20% holdback (`5 * spendable <= 4 * gross`), positive ceiling/unit cost, `limit * unit <= spendable <= gross`.                              |
| CloudGifts | Monotone irreversible phases, single-use redemption, immutable owner/expiry, deferred 30-day clock, `activateBy` enforcement, fork/CI caps. |
