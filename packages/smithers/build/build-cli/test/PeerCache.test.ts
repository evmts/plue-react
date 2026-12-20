import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"
import { type CachedResult, openCache } from "../src/Cache.ts"
import { takeCache } from "../src/Environment.ts"
import { connection, hostBinding, scoped } from "../src/internal/PeerCache.ts"

const repo = "git+https://github.com/Org/Example.git"
const endpoint = "https://smithers.sh/api/repos/org/example/peer-cache"

it("consumes opaque host input once and keeps parse errors generic", () => {
  const packet = JSON.stringify({ url: endpoint, read: "hidden", write: "hidden-writer" })
  const env = { SMITHERS_CACHE_PEER: packet, SMITHERS_CACHE_URL: "elsewhere", SMITHERS_CACHE_READ_TOKEN: "unrelated" }
  const binding = takeCache(env)
  expect(env).toEqual({})
  expect(binding.cacheUrl).toBe(endpoint)
  expect(binding.cacheHost.read()).toBe("hidden")
  expect(binding.cacheHost.write()).toBe("hidden-writer")
  expect(JSON.stringify(binding)).not.toContain("hidden")
  for (const invalid of ["hidden", packet + "!", "null", "{}", " ".repeat(81921)]) {
    const input = { SMITHERS_CACHE_PEER: invalid }
    expect(() => takeCache(input)).toThrow(/^Invalid cache connection$/)
    expect(input).toEqual({})
  }
})

it("keeps login credentials on the issuing host, repository and stage", () => {
  const host = { peer: true, loginRepo: "org/example", read: () => "login", write: () => undefined }
  const result = connection(host, endpoint, repo, {})
  expect(result?.endpoint).toBe(endpoint)
  expect(result?.readToken()).toBe("login")
  expect(result?.writeToken()).toBeUndefined()
  expect(result?.peerScope).toMatch(/^peer-[0-9a-f]{48}$/)
  for (const wrong of [endpoint + "/x", "https://elsewhere", endpoint.replace("https", "http"), "http://localhost"]) {
    expect(connection(host, wrong, repo, {})).toBeUndefined()
  }
  expect(connection(host, endpoint, repo + ".other", {})).toBeUndefined()
  for (
    const guard of ["CI", "SMITHERS_AGENT", "SMITHERS_CACHE_DISCOVERY", "SMITHERS_CACHE_NAMESPACE", "GITHUB_EVENT_NAME"]
  ) {
    expect(connection(host, endpoint, repo, { [guard]: "0" })).toBeUndefined()
  }
})

it("separates private metadata by deployment and repository with stable cross-machine keys", () => {
  const host = { peer: true, read: () => "read", write: () => undefined }
  const scope = (url: string, name: string) => connection(host, url, name, {})!.peerScope
  expect(scope(endpoint, repo)).toBe(scope(endpoint + "/", repo))
  expect(scope(endpoint, repo)).not.toBe(scope(endpoint + "/another", repo))
  expect(scope(endpoint, repo)).not.toBe(scope(endpoint, repo + ".other"))
  expect(() => scope("http://elsewhere", repo)).toThrow()
  expect(() => scope("https://name:password@example.com", repo)).toThrow()
})

it("requires an endpoint and a reader before connecting, including opt-in discovery", () => {
  const host = { peer: true, read: () => " ", write: () => "writer" }
  expect(connection(undefined, endpoint, repo, {})).toBeUndefined()
  expect(connection(host, undefined, repo, {})).toBeUndefined()
  expect(connection({ ...host, write: () => undefined }, endpoint, repo, {})).toBeUndefined()
  const peer = connection(host, undefined, repo, { SMITHERS_CACHE_DISCOVERY: "1" })
  expect(peer?.endpoint).toBe("https://build.smithers.sh")
  expect(peer?.readToken()).toBe("writer")
})

it("separates accounts on a shared disk while retaining the same remote action key after login rotation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "peer-accounts-"))
  const key = "d".repeat(64)
  const result: CachedResult = {
    key,
    target: "Test",
    label: "//:test",
    exitOk: true,
    output: { ok: true },
    storedAt: "2026-12-16T00:00:00.000Z"
  }
  const requests: Array<string> = []
  let stored = ""
  const access = (credential: string) =>
    connection(
      {
        peer: true,
        loginRepo: "org/example",
        read: () => credential,
        write: () => credential
      },
      endpoint,
      repo,
      {}
    )!
  const open = async (credential: string) => {
    const peer = access(credential)
    return scoped(
      await openCache({
        workspaceRoot: directory,
        endpoint: peer.endpoint,
        readToken: peer.readToken,
        writeToken: peer.writeToken,
        localMetadataPartition: peer.peerLocalPartition,
        fetch: async (url, init) => {
          requests.push(String(url))
          if (new Headers(init?.headers).get("authorization") === "Bearer bob") {
            return new Response(null, { status: 404 })
          }
          if (init?.method === "PUT") {
            stored = String(init.body)
            return new Response(null, { status: 201 })
          }
          return new Response(stored, { status: 200 })
        }
      }),
      peer.peerScope
    )
  }
  try {
    const alice = await open("alice")
    await alice.put(key, result)
    await alice.close()
    expect(stored).toContain(access("alice").peerScope)
    expect(stored).not.toContain(access("alice").peerLocalPartition)
    expect(stored).not.toContain("alice")
    const bob = await open("bob")
    expect(await bob.get(key)).toBeNull()
    await bob.close()
    const newLogin = await open("rotated")
    expect((await newLogin.get(key))?.output).toEqual(result.output)
    await newLogin.close()
    expect(requests).toHaveLength(3)
    expect(new Set(requests).size).toBe(1)
    const repeat = await open("rotated")
    expect((await repeat.get(key))?.output).toEqual(result.output)
    await repeat.close()
    expect(requests).toHaveLength(3)
    const switchedBack = await open("bob")
    expect(await switchedBack.get(key)).toBeNull()
    await switchedBack.close()
    expect(requests).toHaveLength(4)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

it("keeps the login out of declarations and consumes its marker even with partial explicit configuration", () => {
  const host = { peer: true, loginRepo: "org/example", read: () => "interactive", write: () => "interactive" }
  expect(hostBinding(true, host, endpoint)).toEqual({ host: undefined, url: undefined })
  expect(hostBinding(false, host, endpoint)).toEqual({ host, url: endpoint })
  const login = { SMITHERS_CACHE_LOGIN: "org/example" }
  expect(takeCache({ ...login }).cacheLogin).toBe("org/example")
  for (
    const name of [
      "SMITHERS_CACHE_URL",
      "SMITHERS_CACHE_TOKEN",
      "SMITHERS_CACHE_READ_TOKEN",
      "SMITHERS_CACHE_WRITE_TOKEN"
    ]
  ) {
    const env = { ...login, [name]: "explicit" }
    expect(takeCache(env).cacheLogin).toBeUndefined()
    expect(env).toEqual({})
  }
})
