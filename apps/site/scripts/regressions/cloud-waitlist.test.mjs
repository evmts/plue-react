import { strict as assert } from "node:assert"
import { readFileSync } from "node:fs"
import { test } from "node:test"

test("terms explain the waitlist without advertising plans or weakening existing customer protections", () => {
  const terms = readFileSync(new URL("../../src/pages/terms.md", import.meta.url), "utf8")
  assert.match(terms, /\[Join the private waitlist\]\(https:\/\/ci\.smithers\.sh\/invite\)/)
  assert.match(terms, /not accepting new payments/)
  assert.doesNotMatch(terms, /\$\d|at signup|you can buy|you upgrade/i)
  for (const phrase of ["Cancel anytime", "billing portal if available", "support@smithers.sh", "(/refunds/)", "we refund the unused part"]) {
    assert.ok(terms.includes(phrase), phrase)
  }
})

test("CI invite notice states the fields, retention, withdrawal and internal alert boundary", () => {
  const policy = readFileSync(new URL("../../src/pages/privacy.md", import.meta.url), "utf8")
  for (const phrase of ["email and public GitHub repository URL", "90 days", "withdraw a request", "Resend", "exclude submitted form content"]) {
    assert.ok(policy.includes(phrase), phrase)
  }
})

test("refund requests and cancellation do not depend on a portal command", () => {
  const refunds = readFileSync(new URL("../../src/pages/refunds.md", import.meta.url), "utf8")
  assert.match(refunds, /within 7 days of your first Pro charge/)
  assert.match(refunds, /Cancel anytime by contacting \[support@smithers\.sh\]/)
  assert.doesNotMatch(refunds, /before buying again/)
})
