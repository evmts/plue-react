import { existsSync } from "node:fs"
import { expect, it, vi } from "vitest"
import { beforeRestart, profile, removeProfile } from "./Harness.ts"

it("closes the first Chromium context when setup fails before the crash", async () => {
  const owned = profile()
  const closed = vi.fn()
  try {
    await expect(beforeRestart(owned.directory, "kill", async (context) => {
      context.on("close", closed)
      throw new Error("setup failed")
    })).rejects.toThrow("setup failed")
    expect(closed).toHaveBeenCalledOnce()
  } finally {
    await owned.remove()
  }
  expect(existsSync(owned.directory)).toBe(false)
})

const locked = Object.assign(new Error("profile locked"), { code: "EPERM" })

it("retries a transient profile lock", async () => {
  const remove = vi.fn(async () => {}).mockRejectedValueOnce(locked)
  await removeProfile("profile", remove)
  expect(remove).toHaveBeenCalledTimes(2)
})

it("reports a persistent profile lock after five retries", async () => {
  const remove = vi.fn(async () => {}).mockRejectedValue(locked)
  await expect(removeProfile("profile", remove)).rejects.toBe(locked)
  expect(remove).toHaveBeenCalledTimes(6)
})

it("surfaces unrelated filesystem errors immediately", async () => {
  const failure = Object.assign(new Error("invalid path"), { code: "EINVAL" })
  const remove = vi.fn(async () => {}).mockRejectedValue(failure)
  await expect(removeProfile("profile", remove)).rejects.toBe(failure)
  expect(remove).toHaveBeenCalledOnce()
})
