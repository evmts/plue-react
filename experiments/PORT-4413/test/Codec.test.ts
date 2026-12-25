import { canonicalize } from "@smthrs/canonical"
import * as fc from "fast-check"
import { describe, expect, it } from "vitest"
import * as Codec from "../src/internal/Codec.ts"

const token = fc.uint8Array({ minLength: 32, maxLength: 32 }).map(Codec.tokenOf)

describe("canonical", () => {
  it("writes the shipped serializer's text for any JSON value", () => {
    fc.assert(
      fc.property(fc.jsonValue({ maxDepth: 5 }), (value) => {
        const plain = JSON.parse(JSON.stringify(value)) as unknown
        expect(Codec.canonical(plain)).toBe(canonicalize(plain))
      }),
      { numRuns: 2_000 }
    )
  })

  it("matches it on number formats, key order, absent members and depth", () => {
    let deep: unknown = 1
    for (let depth = 0; depth < 9_990; depth++) deep = depth % 2 === 0 ? { a: deep } : [deep]
    for (const value of [
      { a: 1e21, b: 1e-7, c: -0, d: 5e-324, e: 0.1 + 0.2 },
      { "\u20ac": 1, "\r": 2, "1": 3, "10": 4, "2": 5, "\ud83d\ude00": 6, "\ufb33": 7 },
      { a: undefined, b: [undefined, null], c: {} },
      JSON.parse(`{"__proto__":{"b":1},"a":2}`),
      deep
    ]) expect(Codec.canonical(value)).toBe(canonicalize(value))
  })

  it("refuses what JSON cannot hold", () => {
    for (const value of [Number.NaN, Number.POSITIVE_INFINITY, 1n, () => 1, Symbol("x")]) {
      expect(() => Codec.canonical({ value })).toThrow(TypeError)
    }
  })
})

describe("function identities", () => {
  const identity = (digest: string | null, algorithm = "sha256-source-ephemeral/v4") =>
    ({ _tag: "FunctionIdentity", algorithm, digest, resumeDigest: "source" })
  const node = (body: unknown) =>
    ({ material: { body, inputs: [] }, dependsOn: [], conflicts: [] }) as unknown as Codec.Declaration
  const stored = (body: unknown) => {
    const { bytes, identities } = Codec.encodeDeclaration(node(body), 0, new Map())
    const restored = Codec.resolveDeclaration(Codec.decodeDeclaration(bytes), identities, 0, String)
    return { identities, restored: restored.material.body, text: new TextDecoder().decode(bytes) }
  }

  it("leave a declaration that last one process, and come back in place", () => {
    const body = (first: string, second: string) =>
      ({ z: [identity(first)], a: { deep: identity(second) }, literal: identity(null), kept: identity("c", "sha256-source-captures/v5") })
    const [once, again] = [stored(body("one", "two")), stored(body("three", "four"))]
    expect(once.identities).toEqual(["two", null, "one"])
    expect(once.text).toBe(again.text)
    expect([once.restored, again.restored]).toEqual([body("one", "two"), body("three", "four")])
  })

  it("stay in a body too deep to walk", () => {
    let body: unknown = identity("one")
    for (let depth = 0; depth < 9_900; depth++) body = [body]
    const { identities, restored } = stored(body)
    expect(identities).toEqual([])
    expect(canonicalize(restored)).toBe(canonicalize(body))
  })
})

describe("stored objects", () => {
  it("round-trip", () => {
    const leaf = fc.record({ id: fc.string({ minLength: 1 }), generation: fc.nat(10_000), declaration: token })
    const run = fc.record({ count: fc.nat(500), leaves: token, keys: token })
    fc.assert(fc.property(fc.array(leaf), fc.array(run), (leaves, runs) => {
      const keys = leaves.map(({ declaration: key, generation }) =>
        ({ key, identities: generation % 3 === 0 ? [`digest-${generation}`, null] : [] }))
      expect(Codec.decodeLeaves(Codec.encodeLeaves(leaves))).toEqual(leaves)
      expect(Codec.decodeKeys(Codec.encodeKeys(keys))).toEqual(keys)
      expect(Codec.decodeTree(Codec.encodeTree(runs))).toEqual(runs)
      for (const { key } of keys) expect(Codec.keyToken(Codec.keyOf(key))).toBe(key)
    }))
  })

  it("are refused as another kind, length, version or key format", () => {
    const leaves = Codec.encodeLeaves([{ id: "a", generation: 0, declaration: "\0".repeat(32) }])
    expect(() => Codec.decodeKeys(leaves)).toThrow("Expected a PHK1 object")
    expect(() => Codec.decodeTree(leaves)).toThrow("Expected a PHT1 object")
    expect(() => Codec.decodeLeaves(leaves.subarray(0, leaves.length - 1))).toThrow("bytes")
    expect(() => Codec.decodeLeaves(new Uint8Array(3))).toThrow("Expected a PHL1 object")
    expect(() => Codec.decodeEnvelope(Codec.encodeText(`{"version":"other"}`))).toThrow("Unknown")
    expect(() => Codec.keyToken("key2_" + "0".repeat(64))).toThrow("version-one")
    expect(() => Codec.tokenOfHex("AB".repeat(32))).toThrow("hexadecimal")
  })
})
