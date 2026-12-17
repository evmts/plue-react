import { execFile, execFileSync } from "node:child_process"
import { once } from "node:events"
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { promisify } from "node:util"
import { expect } from "vitest"

const packages = resolve(import.meta.dirname, "../../../../packages")
const bin = join(packages, "ci/bin/smithers-ci.mjs")

/** Run two independent checkouts through the actual CLI protocol and hosted
 * auth/AC/CAS handlers. Only the TLS edge is replaced with loopback HTTP. */
export const checkPeers = async (
  handle: (request: Request) => Promise<Response>,
  prefix: string,
  write: string,
  read: string,
) => {
  const requests: string[] = []
  const server = createServer(async (request, response) => {
    try {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(Buffer.from(chunk))
      const reply = await handle(new Request("https://smithers.sh" + request.url, {
        method: request.method, headers: request.headers as Record<string, string>,
        ...(chunks.length ? { body: Buffer.concat(chunks) } : {}),
      }))
      requests.push([request.method, request.url, reply.status].join(" "))
      response.writeHead(reply.status, Object.fromEntries(reply.headers))
      response.end(Buffer.from(await reply.arrayBuffer()))
    } catch {
      response.destroy()
    }
  })
  const home = await realpath(await mkdtemp(join(tmpdir(), "hosted-peer-")))
  try {
    server.listen(0, "127.0.0.1")
    await once(server, "listening")
    const address = server.address()
    if (!address || typeof address === "string") throw new Error("Missing loopback address")
    const endpoint = "http://127.0.0.1:" + address.port + prefix
    const run = async (name: string, reader: string, writer?: string) => {
      const cwd = join(home, name)
      await mkdir(join(cwd, "node_modules/@smthrs"), { recursive: true })
      await symlink(join(packages, "smithers/build/targets"), join(cwd, "node_modules/@smthrs/targets"), "dir")
      await writeFile(join(cwd, ".gitignore"), "node_modules\n.flows\nout\n")
      await writeFile(join(cwd, "input"), "cross-machine result")
      await writeFile(join(cwd, "WORKSPACE.ts"), `import { Smithers as S } from "@smthrs/targets"
export const Workspace = S.Workspace("example", {
  repository: "git+https://github.com/team/example.git",
  cache: S.Cache({ directory: ".flows" }),
  host: S.Host({ bins: ["sh"] })
})`)
      await writeFile(join(cwd, "PACKAGE.ts"), `import { Smithers as S } from "@smthrs/targets"
export const Package = S.Package({ targets: {
  copy: S.Shell.Build({ shell: "cat input > out", data: [S.file("//input")], outFiles: ["out"] })
} })`)
      const env = { HOME: home, PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, GIT_CONFIG_NOSYSTEM: "1" }
      const git = (...args: string[]) => execFileSync("git", args, { cwd, env })
      git("init", "-q")
      git("add", ".")
      git("-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "example")
      const { stdout, stderr } = await promisify(execFile)(process.execPath, [bin, "check", "--json"], {
        cwd, timeout: 60_000,
        env: { ...env, SMITHERS_CACHE_URL: endpoint, SMITHERS_CACHE_READ_TOKEN: reader, SMITHERS_CACHE_WRITE_TOKEN: writer },
      })
      expect(stdout + stderr).not.toContain(read)
      expect(stdout + stderr).not.toContain(write)
      expect(await readFile(join(cwd, "out"), "utf8")).toBe("cross-machine result")
      return JSON.parse(stdout)
    }
    const published = await run("first", write, write)
    expect(published, requests.join("\n")).toMatchObject({ peerCache: { published: 1 }, results: [{ status: "ran" }] })
    const reused = await run("second", read)
    expect(reused, requests.join("\n")).toMatchObject({ peerCache: { remoteHits: 1 }, results: [{ status: "hit" }] })
    expect(reused.peerCache.downloaded).toBe(published.peerCache.uploaded)
    expect(requests.some(line => line.includes("ac/peer-") && line.includes("%2F"))).toBe(true)
  } finally {
    server.close()
    await rm(home, { recursive: true, force: true })
  }
}
