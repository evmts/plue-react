import { strict as assert } from "node:assert"
import { readFileSync } from "node:fs"
import { test } from "node:test"

test("terms explain the waitlist without advertising plans or weakening existing customer protections", () => {
  const terms = readFileSync(new URL("../../src/pages/terms.md", import.meta.url), "utf8")
  assert.match(terms, /\[Join the private waitlist\]\(https:\/\/ci\.smithers\.sh\/invite\)/)
  assert.match(terms, /not accepting new payments/)
  assert.doesNotMatch(terms, /\$\d|at signup|you can buy|you upgrade/i)
  for (const phrase of ["Cancel anytime", "/billing.portal", "support@smithers.sh", "(/refunds/)", "we refund the unused part"]) {
    assert.ok(terms.includes(phrase), phrase)
  }
})

test("CI invite notice states the fields, retention, withdrawal and internal alert boundary", () => {
  const policy = readFileSync(new URL("../../src/pages/privacy.md", import.meta.url), "utf8")
  for (const phrase of ["email and public GitHub repository URL", "90 days", "withdraw a request", "Resend", "exclude submitted form content"]) {
    assert.ok(policy.includes(phrase), phrase)
  }
})
