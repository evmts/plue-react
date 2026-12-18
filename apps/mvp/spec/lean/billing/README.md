# Cloud Compute Billing Formal Specification (Lean 4)

Formalizes the prepaid cloud compute credits ledger (`apps/mvp/worker/billing/BillingStore.vibe`),
durable credit top-up and admin grant flows (`apps/mvp/worker/billing/BillingFlows.vibe`),
compute access admission gate (`apps/mvp/worker/billing/ComputeAccess.vibe`), and exact integer
micro-USD pricing and proration arithmetic (`apps/mvp/src/features/billing/contract.ts`).

## Verification

With Lean 4.32.0 installed:

```bash
cd apps/mvp/spec/lean/billing
lake build
node check.mjs
```

`check.mjs` compiles every module with `-DwarningAsError=true`, rejects any `sorry`, `admit`,
`axiom`, or `native_decide`, audits every proof with `#print axioms` (permitting only `propext`,
`Classical.choice`, and `Quot.sound`), and verifies the SHA-256 reference vector fixture at
`apps/mvp/tests/fixtures/billing.json`.

To regenerate the fixture after an intentional spec change:

```bash
node apps/mvp/spec/lean/billing/check.mjs --write
```

| Model         | Verified safety properties                                                                                                                                      |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pricing       | Exact integer micro-USD rates, ceiling division monotonicity, proration bounds (`charge <= reserved`, `refund <= reserved`, `charge + refund = reserved`), disjoint legacy quotes. |
| BillingLedger | Value conservation (`balance + spent = purchased + grants + manualRefunds`), ledger-balance equivalence, monotone settled spend & lifetime counters, idempotent webhook/grant replay, single-settlement checkout authenticity, cloud lease no-double-spend, terminal fence (cancel-beats-hold), sponsorship pinning across owner config changes, sandbox exhaustion clamping, cross-person isolation, and compute access admission. |
