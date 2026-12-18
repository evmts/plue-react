import { Stream } from "effect"
import type { CiResult, CiRun } from "../../src/protocol/CiRun.ts"
import { mountCi } from "../../src/ui/CiPage.ts"

function frame(t: number, failure: boolean): CiRun {
  const check = (label: string, needs: string[], start: number, end: number, reason: string, savedMs?: number): CiResult => {
    if (t < start) return { label, needs, status: "waiting" }
    const durationMs = Math.round((Math.min(t, end) - start) * 1_000)
    if (t < end) return { label, needs, status: "running", durationMs, reason }
    if (savedMs !== undefined) return { label, needs, status: "hit", durationMs, reason, savedMs }
    return { label, needs, status: "ran", durationMs, reason }
  }
  const failed = failure && t >= 8.5
  const results: CiResult[] = [
    check("schema", [], 0, 1.5, "No schema changes", 4_100),
    check("types", ["schema"], 1.5, 2.1, "Type definitions unchanged", 14_800),
    check("web:build", ["schema"], 1.5, 5.2, "Changed file · src/cart.tsx"),
    check("lint", ["schema"], 1.5, 3.9, "Changed file · src/cart.tsx"),
  ]
  if (t >= 2) results.push(
    check("api:test", ["types"], 2.1, 3.1, "API inputs unchanged", 36_200),
    failed ? { label: "web:test", needs: ["web:build", "lint"], status: "failed", durationMs: 3_300, reason: "Cart total · expected $24, received $20" }
      : check("web:test", ["web:build", "lint"], 5.2, 8.5, "Testing the updated cart"),
  )
  if (t >= 4) results.push(failed
    ? { label: "checkout", needs: ["api:test", "web:test"], status: "skipped", reason: "A required check failed" }
    : check("checkout", ["api:test", "web:test"], 8.5, 11, "End-to-end purchase test"))
  return {
    title: "acme/storefront", id: "#428", status: failed ? "failed" : t >= 11 ? "passed" : "running",
    durationMs: Math.round(Math.min(t, failed ? 8.5 : 11) * 1_000), results,
  }
}

const params = new URLSearchParams(document.body.dataset.example ?? location.search)
const start = performance.now()
const snapshot = (t: number) => frame(t, params.has("failure"))
const example = params.has("at") ? Stream.make(snapshot(Number(params.get("at"))))
  : Stream.tick("100 millis").pipe(
    Stream.map(() => snapshot((performance.now() - start) / 1000)),
    Stream.takeUntil(run => run.status !== "running"),
  )
const files: Record<string, string[]> = {
  schema: ["schema/cart.json"],
  types: ["src/types/cart.ts", "tsconfig.json"],
  "web:build": ["src/cart.tsx", "src/components/Button.tsx", "vite.config.ts"],
  lint: ["src/cart.tsx", "eslint.config.js"],
  "api:test": ["src/api/cart.ts", "test/api/cart.test.ts"],
  "web:test": ["src/cart.tsx", "test/web/cart.test.tsx", "test/fixtures/products.json"],
  checkout: ["e2e/checkout.spec.ts", "playwright.config.ts"],
}
mountCi(document.getElementById("root")!, example, {
  index: frame(11, false).results.map(({ label, needs }) => ({
    label, dependencies: needs ?? [], inputs: files[label]!.map(path => ({ path })),
  })),
})
