import * as fs from "node:fs"
import * as net from "node:net"
import * as os from "node:os"
import * as path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import * as Server from "../src/Server.ts"
import * as Store from "../src/core/Store.ts"

const roots: Array<string> = []
const makeRoot = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "smithers-debugger-store-"))
  roots.push(dir)
  return dir
}

const freePort = (): Promise<number> =>
  new Promise((resolve) => {
    const probe = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as net.AddressInfo
      probe.close(() => resolve(port))
    })
  })

afterEach(() => {
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe("debugger store and server hardening", () => {
  it("refuses path traversal across script, run, and skill accessors without touching sibling data", () => {
    const root = makeRoot()
    const store = Store.open(root)
    const rev = store.stageRevision("alpha", "// alpha")
    store.commitRevision("alpha", {
      revision: rev,
      digest: Store.digestOf("// alpha"),
      savedAt: new Date().toISOString(),
      note: null,
      description: null,
    })

    for (const bad of ["../scripts", "../../etc", "a/b", "a\\b", "..", ".", "bad\0name", ""]) {
      expect(() => store.removeSkill(bad)).toThrow(Store.UnsafeName)
      expect(() => store.skill(bad)).toThrow(Store.UnsafeName)
      expect(() => store.skillText(bad, 1)).toThrow(Store.UnsafeName)
      expect(() => store.scriptFile(bad, 1)).toThrow(Store.UnsafeName)
      expect(() => store.run(bad)).toThrow(Store.UnsafeName)
    }
    expect(store.script("alpha")?.revisions).toHaveLength(1)
  })

  it("rejects non-positive or non-integer skill revisions and leaves no temp files after atomic writes", () => {
    const root = makeRoot()
    const store = Store.open(root)
    store.saveSkill("audit", "# Audit", { description: "Audit skill", scriptId: "alpha", scriptRevision: 1 })
    expect(store.skillText("audit", 1)).toBe("# Audit")

    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => store.skillText("audit", bad)).toThrow(Store.UnsafeName)
    }

    for (let i = 0; i < 10; i++) {
      store.setConfig({ ui: i % 2 === 0 })
    }
    expect(fs.readdirSync(root).filter((f) => f.endsWith(".tmp"))).toEqual([])
  })

  it("refuses symlink escapes out of the static UI directory", async () => {
    const root = makeRoot()
    const uiDir = path.join(root, "ui")
    const assetsDir = path.join(uiDir, "assets")
    fs.mkdirSync(assetsDir, { recursive: true })
    fs.writeFileSync(path.join(uiDir, "index.html"), "<!doctype html><title>ok</title>")
    const outside = path.join(root, "secret.txt")
    fs.writeFileSync(outside, "do-not-serve")
    fs.symlinkSync(outside, path.join(assetsDir, "escape.js"))

    const port = await freePort()
    const server = await Server.listen({
      port,
      dataDir: root,
      ui: () => uiDir,
      cli: { fetch: async () => new Response("ok") } as unknown as Server.Options["cli"],
    })
    try {
      const ok = await fetch(`${server.url}/`)
      expect(ok.status).toBe(200)
      const escaped = await fetch(`${server.url}/assets/escape.js`)
      expect(escaped.status).toBe(404)
    } finally {
      await server.close()
    }
  })
})

it("preserves line endings and final newlines in script digests", () => {
  const lf = Store.digestOf("// alpha\n")
  const crlf = Store.digestOf("// alpha\r\n")
  const unterminated = Store.digestOf("// alpha")

  expect(lf).not.toBe(crlf)
  expect(lf).not.toBe(unterminated)
  expect(crlf).not.toBe(unterminated)
})
