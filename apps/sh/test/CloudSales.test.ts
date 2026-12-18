import { expect, it } from "vitest"
import { deploymentSales } from "../infra/CloudSales.ts"

it("only enables sales when deploying both Workers with the same enabled build", () => {
  expect(deploymentSales("enabled", "enabled", false)).toBe("enabled")
  expect(() => deploymentSales("enabled", "enabled", true)).toThrow(/ShApi/)
  expect(() => deploymentSales("enabled", undefined, false)).toThrow(/Vite/)
  expect(() => deploymentSales("waitlist", "enabled", true)).toThrow(/Vite/)
})

it("allows a site-only waitlist deployment and fails closed for unknown settings", () => {
  expect(deploymentSales("waitlist", undefined, true)).toBe("waitlist")
  expect(deploymentSales("true", "true", false)).toBe("waitlist")
})
