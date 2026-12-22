import { execFile } from "node:child_process"
import { randomBytes } from "node:crypto"
import { once } from "node:events"
import { existsSync } from "node:fs"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"

const execute = promisify(execFile)

// macOS can start extra threads during locale discovery, which PostgreSQL refuses.
const run = (tool: string, args: string[], timeout: number) =>
  execute(tool, args, { timeout, env: { ...process.env, LC_ALL: "C" } })

async function localPort() {
  const server = createServer()
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const address = server.address()
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
  if (!address || typeof address === "string") throw new Error("No loopback port for PostgreSQL")
  return address.port
}

/** A fresh, authenticated server for the real parent/child ModelStep cases. */
export async function temporaryPostgres() {
  const port = await localPort()
  const password = randomBytes(24).toString("hex")
  const directory = await mkdtemp(join(tmpdir(), "smithers-model-step-"))
  const data = join(directory, "data")
  const pwfile = join(directory, "password")
  const remove = () => rm(directory, { recursive: true, force: true })
  const stop = () => run("pg_ctl", ["-D", data, "-m", "immediate", "-w", "-t", "15", "stop"], 20_000)
  try {
    await writeFile(pwfile, password, { mode: 0o600 })
    await run("initdb", [
      "-D",
      data,
      "-U",
      "smithers",
      "-A",
      "scram-sha-256",
      "--pwfile=" + pwfile,
      "--encoding=UTF8",
      "--locale=C",
      "--no-sync"
    ], 45_000)
    await rm(pwfile)
    const socket = process.platform === "win32" ? "" : " -k ''"
    await run("pg_ctl", [
      "-D",
      data,
      "-l",
      join(directory, "server.log"),
      "-o",
      `-h 127.0.0.1 -p ${port}${socket}`,
      "-w",
      "-t",
      "30",
      "start"
    ], 35_000)
    return {
      port,
      password,
      async close() {
        await stop()
        await remove()
      }
    }
  } catch (error) {
    // Startup may have detached a server before pg_ctl reported a failure.
    if (existsSync(join(data, "postmaster.pid"))) await stop()
    await remove()
    throw error
  }
}
