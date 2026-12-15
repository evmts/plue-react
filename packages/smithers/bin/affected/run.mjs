// A connection requests exactly one check. The client never reads stdin.
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { lstatSync, mkdirSync } from "node:fs"
import { connect } from "node:net"
import { fileURLToPath } from "node:url"
import { setTimeout as delay } from "node:timers/promises"
import { digest, fingerprint } from "./inputs.mjs"

function endpoint() {
  const uid = process.getuid?.()
  if (uid === undefined) throw Error("Affected checks require Unix sockets")
  const dir = "/tmp/smithers-" + uid
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const info = lstatSync(dir)
  if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o077)) throw Error("Expected a private " + dir)
  const key = createHash("sha256").update(JSON.stringify([
    process.cwd(), process.execPath, process.version, process.env.PATH, import.meta.url,
    ...["run", "inputs", "server", "check", "engine"].map((name) => digest(new URL("./" + name + ".mjs", import.meta.url)))
  ])).digest("hex")
  return dir + "/" + key.slice(0, 40) + ".sock"
}

function request(socket) {
  return new Promise((accept, reject) => {
    let data = ""
    const client = connect(socket).setEncoding("utf8")
      .on("connect", () => client.write("run"))
      .on("data", (part) => { data += part })
      .on("error", reject)
      .on("end", () => {
        try {
          accept(JSON.parse(data))
        } catch {
          reject(Error("Affected worker closed without a result"))
        }
      })
  })
}

export async function affected() {
  const socket = endpoint()
  try {
    return await request(socket)
  } catch (error) {
    if (error.code !== "ENOENT" && error.code !== "ECONNREFUSED") throw error
  }
  const child = spawn(process.execPath, [fileURLToPath(new URL("./server.mjs", import.meta.url)), socket], {
    detached: true, stdio: "ignore", env: { PATH: process.env.PATH, HOME: process.cwd(), CI: "1", SKIP_CACHED: "1" }
  })
  child.unref()
  for (let i = 0; i < 100; i++) {
    await delay(20)
    try {
      return await request(socket)
    } catch (error) {
      if (error.code !== "ENOENT" && error.code !== "ECONNREFUSED") throw error
    }
  }
  throw Error("Could not start the affected worker")
}

export async function run(watch) {
  let last
  do {
    try {
      const current = watch ? fingerprint(true) : ""
      if (last !== current) {
        last = current
        const result = await affected()
        if (result.error) throw Error(result.error)
        console.log(JSON.stringify(result))
        process.exitCode = 0
      }
    } catch (error) {
      console.error(error.message)
      process.exitCode = 1
    }
    if (watch) await delay(200)
  } while (watch)
}
