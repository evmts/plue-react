import { chmodSync, mkdtempSync, rmSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"
import { cacheFromLogin, tokenStorePath, writeStoredToken } from "../src/cli/McpRemote.ts"

it.skipIf(process.platform === "win32")("uses only a private, valid, issuer- and scope-bound interactive login", () => {
  const config = mkdtempSync(join(tmpdir(), "smithers-login-"))
  try {
    const repo = "team/example"
    const env = { XDG_CONFIG_HOME: config, SMITHERS_CACHE_LOGIN: repo }
    const file = tokenStorePath(env)
    const discover = () => cacheFromLogin({ ...env })
    const entry = {
      origin: "https://smithers.sh",
      repo,
      token: "sma_" + "e".repeat(64),
      scope: "mcp:read mcp:write",
      expiresAt: null,
      updatedAt: new Date().toISOString()
    }
    expect(discover()).toBeUndefined()
    writeStoredToken(file, { ...entry, origin: "https://elsewhere.example" })
    writeStoredToken(file, { ...entry, repo: "team/other" })
    expect(discover()).toBeUndefined()
    for (const expiresAt of ["2000-01-01T00:00:00.000Z", "malformed"]) {
      writeStoredToken(file, { ...entry, expiresAt })
      expect(discover()).toBeUndefined()
    }
    writeStoredToken(file, { ...entry, scope: "mcp:write" })
    expect(discover()).toBeUndefined()
    writeStoredToken(file, { ...entry, scope: "mcp:read" })
    expect(discover()?.cacheHost.read()).toBe(entry.token)
    expect(discover()?.cacheHost.write()).toBeUndefined()
    writeStoredToken(file, entry)
    const result = discover()
    expect(result?.cacheUrl).toBe("https://smithers.sh/api/repos/team/example/peer-cache")
    expect(result?.cacheHost.write()).toBe(entry.token)
    expect(JSON.stringify(result)).not.toContain(entry.token)
    expect(cacheFromLogin({ ...env, SMITHERS_CACHE_DISCOVERY: "0" })).toBeUndefined()
    expect(cacheFromLogin({ ...env, CI: "1" })).toBeUndefined()
    chmodSync(file, 0o644)
    expect(discover()).toBeUndefined()
    rmSync(file)
    symlinkSync(join(config, "missing"), file)
    expect(discover()).toBeUndefined()
    rmSync(file)
    writeStoredToken(file, { ...entry, repo: null })
    expect(cacheFromLogin(env)?.cacheHost.write()).toBe(entry.token)
    expect(env.SMITHERS_CACHE_LOGIN).toBeUndefined()
  } finally {
    rmSync(config, { recursive: true, force: true })
  }
})
