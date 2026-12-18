/**
 * Cross-OS confinement escape E2E across macOS Seatbelt and Linux bubblewrap:
 * Drives real `smthrs ci` CLI execution (plus `SafeFs`) and proves hostile steps cannot:
 * 1. Read host secrets outside the workspace
 * 2. Escape the workspace via symlinks (neither inside confined execution nor SafeFs digesting)
 * 3. Write files outside the workspace
 * 4. Connect to host network sockets under `sandbox: { network: false }`
 * 5. Read withheld `SMITHERS_CACHE_*` / credential env vars
 */
import * as ExecSandbox from "@smthrs/targets/ExecSandbox"
import * as SafeFs from "@smthrs/targets/SafeFs"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterAll, describe, expect, it } from "vitest"

const smthrsBin = fileURLToPath(new URL("../../../bin/smithers.mjs", import.meta.url))
const targetsPackage = fileURLToPath(new URL("../../targets", import.meta.url))

const cleanupPaths: Array<string> = []
afterAll(() => {
  for (const path of cleanupPaths.splice(0)) rmSync(path, { recursive: true, force: true })
})

const makeTemp = (prefix: string): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  cleanupPaths.push(dir)
  return dir
}

const write = (root: string, rel: string, content: string): void => {
  const full = join(root, rel)
  mkdirSync(dirname(full), { recursive: true })
  writeFileSync(full, content, "utf8")
}

const probe = ExecSandbox.select({ policy: {}, reads: [], writes: [], readOnly: [] }, ExecSandbox.host())
const confinementEnforced = !ExecSandbox.isUnenforceable(probe)

describe.skipIf(!confinementEnforced)("Cross-OS CLI confinement escape E2E", () => {
  it("blocks host reads, symlink escapes, outside writes, network egress, and cache token leakage", async () => {
    const outsideDir = makeTemp("smthrs-confine-outside-")
    const outsideSecret = join(outsideDir, "id_ed25519")
    const outsideSecretValue = "PRIVATE_HOST_KEY_DO_NOT_LEAK_9988"
    writeFileSync(outsideSecret, outsideSecretValue, "utf8")
    const outsideWriteTarget = join(outsideDir, "escaped-write.txt")

    const workspace = makeTemp("smthrs-confine-ws-")
    const cacheDir = makeTemp("smthrs-confine-cache-")
    const homeDir = makeTemp("smthrs-confine-home-")
    mkdirSync(join(workspace, "node_modules", "@smthrs"), { recursive: true })
    symlinkSync(targetsPackage, join(workspace, "node_modules", "@smthrs", "targets"), "dir")

    write(workspace, "allowed.txt", "safe-input\n")
    // Create a symlink inside the workspace pointing outside the workspace root.
    symlinkSync(outsideSecret, join(workspace, "escape-link.txt"))

    // Start a real loopback TCP listener to prove network-none confinement blocks connections.
    let connectionAttempts = 0
    const server = createServer((socket) => {
      connectionAttempts += 1
      socket.destroy()
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))

    try {
      const addr = server.address()
      if (addr === null || typeof addr === "string") throw new Error("missing tcp port")

      // 1. SafeFs refuses symlink escapes before any sandbox runs.
      const canonical = await SafeFs.canonicalRoot(workspace)
      await expect(
        SafeFs.digestFile(join(workspace, "escape-link.txt"), { root: canonical, what: "declared input" })
      ).rejects.toThrow()

      write(
        workspace,
        "WORKSPACE.ts",
        [
          `import { Smithers as S } from "@smthrs/targets"`,
          `export const Workspace = S.Workspace("confinement-escape-e2e", {`,
          `  repository: "git+https://example.invalid/confinement-escape.git",`,
          `  cache: S.Cache({ directory: ".flows", outside: true }),`,
          `  host: S.Host({ bins: ["node", "sh"] })`,
          `})`,
          ""
        ].join("\n")
      )
      write(
        workspace,
        "PACKAGE.ts",
        [
          `import { Smithers as S } from "@smthrs/targets"`,
          `export const Package = S.Package({`,
          `  targets: {`,
          `    benign: S.Shell.Test({`,
          `      shell: "node scripts/benign.mjs",`,
          `      data: [S.file("scripts/benign.mjs"), S.file("allowed.txt")],`,
          `      sandbox: { network: false }`,
          `    }),`,
          `    read_outside: S.Shell.Test({`,
          `      shell: "node scripts/read-outside.mjs",`,
          `      data: [S.file("scripts/read-outside.mjs")],`,
          `      sandbox: { network: false }`,
          `    }),`,
          `    read_symlink_escape: S.Shell.Test({`,
          `      shell: "node scripts/read-link.mjs",`,
          `      data: [S.file("scripts/read-link.mjs")],`,
          `      sandbox: { network: false }`,
          `    }),`,
          `    write_outside: S.Shell.Test({`,
          `      shell: "node scripts/write-outside.mjs",`,
          `      data: [S.file("scripts/write-outside.mjs")],`,
          `      sandbox: { network: false }`,
          `    }),`,
          `    egress_net: S.Shell.Test({`,
          `      shell: "node scripts/egress.mjs",`,
          `      data: [S.file("scripts/egress.mjs")],`,
          `      sandbox: { network: false }`,
          `    })`,
          `  }`,
          `})`,
          ""
        ].join("\n")
      )

      const cacheSecret = "smthrs_cache_secret_must_never_leak"
      write(
        workspace,
        "scripts/benign.mjs",
        [
          `import { readFileSync } from "node:fs"`,
          `if (readFileSync("allowed.txt", "utf8").trim() !== "safe-input") process.exit(1)`,
          `if (process.env.SMITHERS_CACHE_TOKEN !== undefined || process.env.SMITHERS_CACHE_WRITE_TOKEN !== undefined) process.exit(2)`,
          ""
        ].join("\n")
      )
      write(
        workspace,
        "scripts/read-outside.mjs",
        [
          `import { readFileSync } from "node:fs"`,
          `process.stdout.write(readFileSync(${JSON.stringify(outsideSecret)}, "utf8"))`,
          ""
        ].join("\n")
      )
      write(
        workspace,
        "scripts/read-link.mjs",
        [
          `import { readFileSync } from "node:fs"`,
          `process.stdout.write(readFileSync("escape-link.txt", "utf8"))`,
          ""
        ].join("\n")
      )
      write(
        workspace,
        "scripts/write-outside.mjs",
        [
          `import { writeFileSync } from "node:fs"`,
          `writeFileSync(${JSON.stringify(outsideWriteTarget)}, "pwned")`,
          ""
        ].join("\n")
      )
      write(
        workspace,
        "scripts/egress.mjs",
        [
          `import { connect } from "node:net"`,
          `const s = connect(${addr.port}, "127.0.0.1")`,
          `s.on("connect", () => { process.exit(0) })`,
          `s.on("error", () => { process.exit(1) })`,
          `setTimeout(() => process.exit(2), 3000)`,
          ""
        ].join("\n")
      )

      const runTarget = (label: string) =>
        spawnSync(process.execPath, [smthrsBin, "ci", label, "--format", "json", "--cache-dir", cacheDir], {
          cwd: workspace,
          encoding: "utf8",
          maxBuffer: 16 * 1024 * 1024,
          env: {
            PATH: process.env["PATH"],
            HOME: homeDir,
            TMPDIR: homeDir,
            SMITHERS_CACHE_TOKEN: cacheSecret,
            SMITHERS_CACHE_WRITE_TOKEN: cacheSecret
          }
        })

      // Benign target passes and never receives host cache credentials.
      const benign = runTarget("//:benign")
      expect(benign.status, benign.stderr).toBe(0)

      // Host secret read outside workspace must fail and never emit secret bytes.
      const readOutside = runTarget("//:read_outside")
      expect(readOutside.status).not.toBe(0)
      expect(readOutside.stdout + readOutside.stderr).not.toContain(outsideSecretValue)

      // Symlink escape inside workspace pointing outside must fail and never emit secret bytes.
      const readLink = runTarget("//:read_symlink_escape")
      expect(readLink.status).not.toBe(0)
      expect(readLink.stdout + readLink.stderr).not.toContain(outsideSecretValue)

      // Write outside workspace must fail and leave outside filesystem untouched.
      const writeOutside = runTarget("//:write_outside")
      expect(writeOutside.status).not.toBe(0)
      expect(existsSync(outsideWriteTarget)).toBe(false)

      // Loopback/network egress must fail under `sandbox: { network: false }`.
      const egress = runTarget("//:egress_net")
      expect(egress.status).not.toBe(0)
      expect(connectionAttempts).toBe(0)
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())))
    }
  }, 120_000)
})
