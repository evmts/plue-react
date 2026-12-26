/** The Landlock mechanism fails closed, and enforces what it claims. The full matrix is bench/confinement.ts. */
import { ProcessConfinement, type Profile } from "@smthrs/kernel/ProcessConfinement"
import * as ProcessLedger from "@smthrs/kernel/ProcessLedger"
import { describe, expect, test } from "bun:test"
import { Effect, Exit, Layer, Redacted, Stream } from "effect"
import * as ChildProcess from "effect/process/ChildProcess"
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner"
import { existsSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import * as Confinement from "../src/Confinement.ts"
import * as OneFileHost from "../src/OneFileHost.ts"
import { fresh } from "./support.ts"

const base = realpathSync(fresh("landlock"))
const root = join(base, "workspace")
for (const name of ["in", "out", "closed"]) mkdirSync(join(root, name), { recursive: true })
writeFileSync(join(root, "in/a.txt"), "granted")
writeFileSync(join(root, "closed/b.txt"), "ungranted")
writeFileSync(join(base, "secret.txt"), "secret")
symlinkSync(base, join(root, "escape"))

const profile: Profile = { workspaceRoot: root, reads: ["in"], writes: ["out"], readOnly: [], network: "none" }
const layer = OneFileHost.layerContainedAt(root, { graceMs: 200 }).pipe(
  Layer.provide(ProcessLedger.layerMemory({ hostId: "landlock", ownerPid: process.pid }))
)
const run = (command: ChildProcess.StandardCommand, using: Profile = profile) =>
  Effect.runPromise(
    Effect.gen(function*() {
      const child = yield* (yield* ChildProcessSpawner).spawn(yield* (yield* ProcessConfinement).confine(command, using))
      const [out, code] = yield* Effect.all([child.stdout.pipe(Stream.decodeText(), Stream.mkString), child.exitCode], { concurrency: 2 })
      return { out, code: Number(code) }
    }).pipe(Effect.scoped, Effect.exit, Effect.provide(layer))
  )
const sh = (script: string, env?: Record<string, string>) =>
  ChildProcess.make("/bin/sh", ["-c", script], { cwd: root, ...env === undefined ? {} : { env } })
const refusal = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isSuccess(exit) ? "allowed" : (exit.cause.reasons[0] as any)?.error?.reason?._tag

describe("a confined command", () => {
  test("reads and writes only what was granted", async () => {
    const seen = await run(sh("cat in/a.txt; echo x > out/made; cat closed/b.txt; cat ../secret.txt; cat escape/secret.txt; echo x > ../made; :"))
    expect(seen).toEqual(Exit.succeed({ out: "granted", code: 0 }))
    expect(existsSync(join(root, "out/made"))).toBe(true)
    expect(existsSync(join(base, "made"))).toBe(false)
  }, 30_000)

  test("gets its own home and none of the host's environment", async () => {
    process.env.HOST_ONLY = "leak"
    const seen = await run(sh("echo \"${HOST_ONLY-unset} $DECLARED\"; [ -w \"$HOME\" ] && [ -w \"$TMPDIR\" ] && echo private", { DECLARED: "yes" }))
    expect(seen).toEqual(Exit.succeed({ out: "unset yes\nprivate\n", code: 0 }))
  }, 30_000)

  test("passes the restriction on to a daemon it starts", async () => {
    const seen = await run(sh("setsid sh -c 'cat ../secret.txt 2>/dev/null || echo refused'"))
    expect(seen).toEqual(Exit.succeed({ out: "refused\n", code: 0 }))
  }, 30_000)
})

describe("confinement is refused, never weakened, when", () => {
  test("a read-only tree lies inside a writable one", async () =>
    expect(refusal(await run(sh("true"), { ...profile, writes: ["."], readOnly: ["in"] }))).toBe("PermissionDenied"))
  test("the working directory is outside the workspace", async () =>
    expect(refusal(await run(ChildProcess.make("/bin/true", [], { cwd: base })))).toBe("PermissionDenied"))
  test("a grant leaves the workspace", async () =>
    expect(refusal(await run(sh("true"), { ...profile, writes: ["../elsewhere"] }))).toBe("PermissionDenied"))
  test("a grant is a link", async () =>
    expect(refusal(await run(sh("true"), { ...profile, reads: ["escape"] }))).toBe("PermissionDenied"))
  test("a secret would reach the confined command", async () =>
    expect(refusal(await run(ChildProcess.make("/bin/echo", [Redacted.make("x")], { cwd: root })))).toBe("PermissionDenied"))
  test("the kernel has no usable Landlock", async () => {
    // A keeper that reports ABI 2, as an older kernel would.
    const old = join(base, "old-keeper")
    writeFileSync(old, "#!/bin/sh\necho 2\n", { mode: 0o700 })
    const service = Confinement.make({ keeper: old, scratch: base })
    expect(refusal(await Effect.runPromise(service.confine(sh("true"), profile).pipe(Effect.scoped, Effect.exit)))).toBe("NotFound")
  })
  test("the helper is missing", async () => {
    const service = Confinement.make({ keeper: join(base, "absent"), scratch: base })
    expect(refusal(await Effect.runPromise(service.confine(sh("true"), profile).pipe(Effect.scoped, Effect.exit)))).toBe("NotFound")
  })
})
