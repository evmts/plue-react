/**
 * The dprint plugins a format check loads: read from the configuration's
 * pins, fetched by the build itself and kept only when their bytes hash to the
 * pin. The fetches go through a transport the test controls.
 */
import { Effect, Layer } from "effect"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import { createHash } from "node:crypto"
import * as NodeFs from "node:fs"
import * as NodeOs from "node:os"
import * as NodePath from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import * as DprintPlugins from "../src/internal/DprintPlugins.ts"

const roots: Array<string> = []
afterEach(() => {
  for (const root of roots.splice(0)) NodeFs.rmSync(root, { recursive: true, force: true })
})

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex")
const typescriptBytes = "typescript plugin\n"
const jsonBytes = "json plugin\n"
const typescript = { url: "https://plugins.dprint.dev/typescript-0.93.4.wasm", sha256: sha256(typescriptBytes) }
const json = { url: "https://plugins.dprint.dev/json-0.21.1.wasm", sha256: sha256(jsonBytes) }

const workspace = () => {
  const root = NodeFs.realpathSync(NodeFs.mkdtempSync(NodePath.join(NodeOs.tmpdir(), "smithers-dprint-plugins-")))
  roots.push(root)
  NodeFs.mkdirSync(NodePath.join(root, ".flows"))
  const config = (value: unknown, text = JSON.stringify(value)) => {
    const path = NodePath.join(root, `dprint-${Math.random().toString(36).slice(2)}.json`)
    NodeFs.writeFileSync(path, text)
    return path
  }
  return { root, config }
}

/** A transport that serves `bodies` by URL and counts each request; any other URL is a 404. */
const serving = (bodies: Readonly<Record<string, string>>) => {
  const requests: Array<string> = []
  const transport = Layer.succeed(HttpClient.HttpClient)(HttpClient.make((request) => {
    requests.push(request.url)
    const body = bodies[request.url]
    return Effect.succeed(
      HttpClientResponse.fromWeb(request, new Response(body ?? "missing", { status: body === undefined ? 404 : 200 }))
    )
  }))
  return { transport, requests }
}

describe("the plugins a configuration pins", () => {
  it("are each remote .wasm and its sha256, in the order the configuration names them", () => {
    const { config } = workspace()
    expect(
      DprintPlugins.pins(config({ plugins: [`${typescript.url}@${typescript.sha256}`, `${json.url}@${json.sha256}`] }))
    )
      .toEqual([typescript, json])
    expect(DprintPlugins.pins(config({}))).toEqual([])
  })

  it("cannot be read from a configuration that extends another, is not plain JSON, or pins no checksum", () => {
    const { config } = workspace()
    const unpinned = "a dprint plugin is not a remote .wasm pinned by its checksum"
    expect(DprintPlugins.pins(config({ extends: "base.json", plugins: [] }))).toBe(
      "the dprint configuration extends another, whose plugins no key covers"
    )
    const commented = config(undefined, "{ // a comment\n}")
    expect(DprintPlugins.pins(commented)).toBe(
      `the dprint configuration ${commented} is not plain JSON, so the plugins it names cannot be read`
    )
    expect(DprintPlugins.pins(config({ plugins: [typescript.url] }))).toBe(unpinned)
    expect(DprintPlugins.pins(config({ plugins: [`http://plugins.dprint.dev/json.wasm@${json.sha256}`] }))).toBe(
      unpinned
    )
    expect(DprintPlugins.pins(config({ plugins: [`https://plugins.dprint.dev/json.js@${json.sha256}`] }))).toBe(
      unpinned
    )
    expect(DprintPlugins.pins(config({ plugins: "not a list" }))).toBe(unpinned)
    expect(DprintPlugins.pins(config({ plugins: [{ url: typescript.url, sha256: typescript.sha256 }] }))).toBe(unpinned)
  })
})

describe("making sure the pinned plugins are kept", () => {
  it("fetches each plugin once and keeps it under the cache directory, named by its pin", async () => {
    const { root } = workspace()
    const { transport, requests } = serving({ [typescript.url]: typescriptBytes, [json.url]: jsonBytes })
    await DprintPlugins.ensure({ root, cacheDirectory: ".flows", plugins: [typescript, json], transport })
    const kept = DprintPlugins.file(root, ".flows", typescript.sha256)
    expect(kept).toBe(NodePath.join(root, ".flows", "dprint-plugins", `${typescript.sha256}.wasm`))
    expect(NodeFs.readFileSync(kept, "utf8")).toBe(typescriptBytes)
    expect(NodeFs.readFileSync(DprintPlugins.file(root, ".flows", json.sha256), "utf8")).toBe(jsonBytes)
    // Verify the files, then reuse their digests while unchanged.
    const reuse = () => DprintPlugins.ensure({ root, cacheDirectory: ".flows", plugins: [typescript, json], transport })
    await reuse()
    await reuse()
    expect(requests.sort()).toEqual([json.url, typescript.url])
  })

  it("leaves a directory at the pinned path intact and refuses to fetch over it", async () => {
    const { root } = workspace()
    const { transport, requests } = serving({ [typescript.url]: typescriptBytes })
    const kept = DprintPlugins.file(root, ".flows", typescript.sha256)
    NodeFs.mkdirSync(kept, { recursive: true })
    const marker = NodePath.join(kept, "keep")
    NodeFs.writeFileSync(marker, "untouched")
    await expect(DprintPlugins.ensure({ root, cacheDirectory: ".flows", plugins: [typescript], transport })).rejects
      .toMatchObject({ code: "ERR_FS_EISDIR" })
    expect(NodeFs.readFileSync(marker, "utf8")).toBe("untouched")
    expect(requests).toEqual([])
  })

  it("keeps nothing whose bytes do not hash to the pin", async () => {
    const { root } = workspace()
    const { transport } = serving({ [typescript.url]: "substituted bytes\n" })
    await expect(DprintPlugins.ensure({ root, cacheDirectory: ".flows", plugins: [typescript], transport })).rejects
      .toMatchObject({ code: "digest_mismatch", expectedSha256: typescript.sha256 })
    expect(NodeFs.readdirSync(NodePath.join(root, ".flows", "dprint-plugins"))).toEqual([])
  })

  it("fetches a kept file again when its bytes no longer hash to its pin", async () => {
    const { root } = workspace()
    const { transport, requests } = serving({ [typescript.url]: typescriptBytes })
    const kept = DprintPlugins.file(root, ".flows", typescript.sha256)
    NodeFs.mkdirSync(NodePath.dirname(kept), { recursive: true })
    NodeFs.writeFileSync(kept, "tampered\n")
    await DprintPlugins.ensure({ root, cacheDirectory: ".flows", plugins: [typescript], transport })
    expect(NodeFs.readFileSync(kept, "utf8")).toBe(typescriptBytes)
    expect(requests).toEqual([typescript.url])
  })

  it("removes a tampered file even when the plugin cannot be fetched again", async () => {
    const { root } = workspace()
    const { transport } = serving({})
    const kept = DprintPlugins.file(root, ".flows", typescript.sha256)
    NodeFs.mkdirSync(NodePath.dirname(kept), { recursive: true })
    NodeFs.writeFileSync(kept, "tampered\n")
    await expect(DprintPlugins.ensure({ root, cacheDirectory: ".flows", plugins: [typescript], transport })).rejects
      .toMatchObject({ code: "unexpected_status" })
    expect(NodeFs.existsSync(kept)).toBe(false)
  })

  it("shares one fetch among checks that pin the same plugin at once", async () => {
    const { root } = workspace()
    const { transport, requests } = serving({ [typescript.url]: typescriptBytes })
    await Promise.all(
      [1, 2, 3].map(() => DprintPlugins.ensure({ root, cacheDirectory: ".flows", plugins: [typescript], transport }))
    )
    expect(requests).toEqual([typescript.url])
  })
})
