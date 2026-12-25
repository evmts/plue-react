/** Real executable contracts, scheduled in the bounded CLI worker pool. */
import { execFileSync, spawn, spawnSync } from "node:child_process"
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from "node:fs"
import { stripTypeScriptTypes } from "node:module"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { pathToFileURL } from "node:url"
import { describe, expect, it } from "vitest"
import * as ControlBridge from "../src/cli/ControlBridge.ts"
import * as Environment from "../src/Environment.ts"
import { Version } from "../src/index.ts"
import {
  binDirectory,
  executable,
  freePort,
  inEmptyDirectory,
  launch,
  packageRoot,
  processBudget,
  refusal,
  run,
  runIn,
  scriptedHost,
  shim,
  temporaryDirectoryPrefix
} from "./support/bin.ts"
import { childEnvironment, spawnNodeSync } from "./support/node-child.ts"

describe("reserved system flow ids", processBudget, () => {
  // `SystemFlows.catalog` reserves 23 `system/*` ids so the control plane can
  // project a verb onto a flow row. None of them has a body in rc.0, so a
  // launch parks at `accepted` and never moves: the "partial appearance"
  // the release policy forbids. They are not flows an operator may name.
  it("refuses to plan a reserved system flow", () => {
    const result = run(["plan", "system/replay", "--json"])

    expect(result.status).toBe(1)
    expect(result.stderr).toContain("smthrs flow plan system/replay")
    expect(result.stderr).toContain("reserved system flow")
    expect(result.stdout).not.toContain("planId")
  })

  it("refuses to launch a reserved system flow instead of parking a run forever", () => {
    const result = run(["up", "system/release", "--json"])

    expect(result.status).toBe(1)
    expect(result.stderr).toContain("smthrs flow start system/release")
    expect(result.stdout).not.toContain("Accepted")
  })

  it("lists no reserved system flow", () => {
    const result = run(["ls", "--json"])
    const listed = JSON.parse(result.stdout) as {
      readonly items: ReadonlyArray<{ readonly flowId: string }>
    }

    expect(result.status).toBe(0)
    expect(listed.items.filter((item) => item.flowId.startsWith("system/"))).toEqual([])
  })
})

describe("the SQLite-only database contract", processBudget, () => {
  it("accepts `--backend sqlite` as a no-op and exits 0", () => {
    const result = run(["--backend", "sqlite", "--json", "ls"])

    expect(result.status).toBe(0)
    expect(JSON.parse(result.stdout)).toMatchObject({ _tag: "flows" })
  })

  it("refuses `--backend pglite` with the release policy's sentence", () => {
    const result = run(["--backend", "pglite", "ls"])

    expect(result.status).toBe(1)
    // The whole sentence, not a substring: the unsupported-name contract fixes it, and a
    // paraphrase that still contains "unsupported_database" is a contract
    // change an operator's script would not see coming.
    expect(result.stderr.trim()).toBe(Environment.unsupportedBackendMessage)
  })

  it.each([
    ["flow", "list"],
    ["flow", "show", "absent"],
    ["runs", "list"],
    ["runs", "show", "absent"],
    ["runs", "logs", "absent"],
    ["approvals", "list"]
  ])("refuses SMITHERS_BACKEND=mysql, which a script exports rather than passes (%s %s)", (...args) => {
    // A saved remote profile can route these local database checks to the login prompt.
    const result = inEmptyDirectory((cwd) =>
      runIn(cwd, [...args, "--json"], {
        XDG_CONFIG_HOME: join(cwd, ".config"),
        SMITHERS_BACKEND: "mysql",
        SMITHERS_REMOTE: ""
      })
    )

    expect(result.status).toBe(1)
    expect(JSON.parse(result.stdout).message).toBe(Environment.unsupportedBackendMessage)
  })

  it("recognizes PostgreSQL configuration and announces only unused test configuration", () => {
    const result = run(["--json", "ls"], {
      SMITHERS_BACKEND: "sqlite",
      SMITHERS_POSTGRES_URL: "postgres://localhost/smithers",
      SMITHERS_TEST_PG_URL: "postgres://localhost/test"
    })

    // A notice, not a refusal: these names are ignored, and an
    // ignored name must not change what the command does or what it returns.
    expect(result.status).toBe(0)
    expect(JSON.parse(result.stdout)).toMatchObject({ _tag: "flows" })
    expect(result.stderr.split("\n").filter((line) => line.startsWith("ignored: "))).toEqual([
      // The storage notice names the release, which the bump keeps equal to this package's.
      `ignored: SMITHERS_TEST_PG_URL has no effect in ${Version.packageVersion} (use SMITHERS_POSTGRES_URL to select PostgreSQL)`
    ])
  })

  it("refuses a 0.x database file by its contract code in structured output", () => {
    const cwd = mkdtempSync(temporaryDirectoryPrefix)
    try {
      mkdirSync(join(cwd, ".flows"))
      // One table and no `flows_migrations`: exactly the shape the guard
      // refuses, and exactly the shape a 0.x `smithers.db` has.
      const zeroX = new DatabaseSync(join(cwd, ".flows", "control.db"))
      zeroX.exec("CREATE TABLE _smithers_runs (id TEXT PRIMARY KEY)")
      zeroX.close()

      const result = runIn(cwd, ["runs", "list", "--json"], {
        XDG_CONFIG_HOME: join(cwd, ".config"),
        SMITHERS_REMOTE: ""
      })

      expect(result.status).toBe(1)
      const error = JSON.parse(result.stdout)
      expect(error.code).toBe("unsupported_database_file")
      expect(error.message).toContain("is not a Smithers 1.0 database")
      // The tagged-error name is how the value travelled, not what the
      // contract promises an operator or what a script greps for.
      expect(result.stdout).not.toContain("@smthrs/database/UnsupportedDatabase")
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })
})

describe("the served gateway", processBudget, () => {
  it.each(["serve", "gateway"])("%s answers every mount and starts the scheduler", async (verb) => {
    const port = await freePort()
    const cwd = mkdtempSync(temporaryDirectoryPrefix)
    const child = spawn(process.execPath, [
      "--no-warnings",
      "--import",
      scriptedHost,
      executable,
      verb,
      // 538b5500d413 suppresses progress for piped auto-audience output.
      "--audience",
      "human",
      "--ui",
      "plain",
      "--port",
      String(port)
    ], {
      cwd,
      env: childEnvironment()
    })
    const exited = new Promise((resolve) => child.once("exit", resolve))
    let banner = ""
    child.stderr.setEncoding("utf8")
    child.stderr.on("data", (chunk: string) => {
      banner += chunk
    })
    try {
      const base = `http://127.0.0.1:${port}`
      const deadline = Date.now() + 120_000
      let health: Response | undefined
      for (;;) {
        if (child.exitCode !== null || child.signalCode !== null) {
          throw new Error(`Gateway exited before readiness: ${banner}`)
        }
        try {
          health = await fetch(`${base}/health`)
          break
        } catch (cause) {
          if (Date.now() > deadline) throw cause
          await new Promise((resolve) => setTimeout(resolve, 250))
        }
      }

      // `GET /health` is the probe a supervisor uses to decide whether the
      // gateway it found belongs to this workspace, so it answers unauthenticated
      // and carries identity only.
      expect(health!.status).toBe(200)
      const identity = await health!.json() as Record<string, unknown>
      expect(typeof identity.workspaceHash).toBe("string")
      expect(identity.version).toBe(Version.packageVersion)

      const database = new DatabaseSync(join(cwd, ".flows", "control.db"), { readOnly: true })
      try {
        const heartbeat = database.prepare("SELECT ticked_at_ms FROM flows_scheduler_heartbeat")
        const deadline = Date.now() + 10_000
        while (heartbeat.get() === undefined && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 100))
        }
        expect(heartbeat.get()).toEqual({ ticked_at_ms: expect.any(Number) })
      } finally {
        database.close()
      }

      // The three RPC mounts. A 404 here is the defect this case exists for:
      // the banner advertised routes only the control server carried.
      for (const path of ["/rpc", "/projections", "/sync"]) {
        const response = await fetch(`${base}${path}`, {
          method: "POST",
          headers: { "content-type": "application/ndjson" },
          body: ""
        })
        expect({ path, status: response.status }).not.toEqual({ path, status: 404 })
      }

      // Every line the banner advertises is a route that answered.
      expect(banner).toContain(`${base}/health`)
      expect(banner).toContain(`${base}/sync`)
      expect(banner).toContain("/projections/ws")
    } finally {
      child.kill("SIGTERM")
      await exited
      rmSync(cwd, { recursive: true, force: true })
    }
  }, 240_000)
})

describe("the --json stdout contract", processBudget, () => {
  it("prints exactly one JSON document on stdout and nothing else", () => {
    const result = run(["--json", "ls"])

    expect(result.status).toBe(0)
    expect(result.stdout.trimEnd().split("\n")).toHaveLength(1)
    expect(() => JSON.parse(result.stdout)).not.toThrow()
  })

  it("keeps the JSON document on stdout under --quiet", () => {
    const result = run(["--json", "--quiet", "ls"])

    expect(result.status).toBe(0)
    expect(JSON.parse(result.stdout)).toMatchObject({ _tag: "flows" })
  })
})

describe("flow start outside a repository", processBudget, () => {
  it.each([false, true])(
    "refuses without loading the retained Effect command tree (explicit root %s)",
    (explicit) =>
      inEmptyDirectory((cwd) => {
        const log = join(cwd, "modules.json")
        // Observes the real process's module loading and changes none of it.
        const observer = `
        import { registerHooks } from "node:module"
        import { writeFileSync } from "node:fs"
        const urls = new Set()
        let during
        registerHooks({
          resolve(specifier, context, next) {
            const resolved = next(specifier, context)
            urls.add(resolved.url)
            return resolved
          },
          load(url, context, next) {
            if (url.split("?")[0].endsWith("/src/Cli.ts")) during = process.env.VIBELANG_PROJECT
            urls.add(url)
            return next(url, context)
          }
        })
        process.on("exit", () => writeFileSync(${JSON.stringify(log)}, JSON.stringify({
          urls: [...urls], during, after: process.env.VIBELANG_PROJECT
        })))
      `
        const result = spawnNodeSync([
          "--no-warnings",
          "--import",
          `data:text/javascript,${encodeURIComponent(observer)}`,
          executable,
          "flow",
          "start",
          "missing",
          ...(explicit ? ["--root", cwd] : [])
        ], {
          cwd,
          encoding: "utf8",
          timeout: 180_000,
          env: { ...process.env, HOME: cwd, NODE_OPTIONS: "", VIBELANG_PROJECT: undefined }
        })
        expect(result.error).toBeUndefined()
        expect(result.stdout).toContain("code: no_flows")

        const observed = JSON.parse(readFileSync(log, "utf8")) as {
          readonly urls: ReadonlyArray<string>
          readonly during?: string
          readonly after?: string
        }
        expect(observed.during).toBe(explicit ? join(packageRoot, "tsconfig.json") : undefined)
        expect(observed.after).toBeUndefined()
        const loaded = observed.urls.map((url) => url.split("?")[0]!)
        const loads = (path: string) => loaded.includes(pathToFileURL(join(packageRoot, "src", path)).href)
        expect(loads("internal/FlowProject.ts")).toBe(true)
        expect(loads("Cli.ts")).toBe(explicit)
        expect(loads("cli/ControlBridge.ts")).toBe(explicit)
        expect(loads("cli/ControlCommands.ts")).toBe(explicit)
        // Register the commands without loading GitHub clients or stack operations.
        expect(loads("operator/Integrations.ts")).toBe(explicit)
        expect(loads("internal/backend/Stack.ts")).toBe(false)
        expect(loaded.some((url) => url.endsWith("/github/GitHubClient.ts"))).toBe(false)
        // Register the fleet commands without initializing their local collectors.
        expect(loads("commands/Node.ts")).toBe(explicit)
        expect(loads("node/Collectors.ts")).toBe(false)
        expect(
          ["Command.ts", "Legacy.ts", "Doctor.ts", "ClaudeMirror.ts", "commands/Migrate.ts", "commands/Claude.ts"]
            .filter(loads)
        ).toEqual([])
      })
  )

  it("still runs the retained Effect command tree through ControlBridge.invoke", async () => {
    const cwd = mkdtempSync(temporaryDirectoryPrefix)
    try {
      const listed = await ControlBridge.invoke(["ls"], { root: cwd, quiet: true }, {
        environment: { ...process.env, SMITHERS_REMOTE: "" }
      })
      expect(listed).toMatchObject({ _tag: "flows" })
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })
})

describe("the signal exit codes", processBudget, () => {
  const interrupted = async (signal: "SIGINT" | "SIGTERM") => {
    const cwd = mkdtempSync(temporaryDirectoryPrefix)
    try {
      const child = spawn(
        process.execPath,
        ["--no-warnings", "--import", scriptedHost, executable, "logs", "--follow"],
        {
          cwd,
          env: childEnvironment(),
          stdio: ["ignore", "pipe", "pipe"]
        }
      )
      const exited = new Promise<{ readonly status: number | null; readonly signal: string | null }>((resolve) => {
        child.on("exit", (status, killedBy) => resolve({ status, signal: killedBy }))
      })
      // The signal has to land after the handler is installed and the engine
      // has opened its database. A fixed sleep is a race: on a loaded machine
      // the module graph alone can take seconds to parse, and the process then
      // dies from the default action instead of running its teardown. The
      // control database appearing is the readiness proof.
      const database = join(cwd, ".flows", "control.db")
      const deadline = Date.now() + 120_000
      while (!existsSync(database) && Date.now() < deadline) await new Promise((wake) => setTimeout(wake, 25))
      expect(existsSync(database)).toBe(true)
      child.kill(signal)
      return await exited
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  }

  it("exits 130 on SIGINT", async () => {
    expect(await interrupted("SIGINT")).toEqual({ status: 130, signal: null })
  }, 240_000)

  it("exits 143 on SIGTERM", async () => {
    expect(await interrupted("SIGTERM")).toEqual({ status: 143, signal: null })
  }, 240_000)
})

describe("the smithers bin shim", processBudget, () => {
  it("declares smthrs and its smithers alias on one shim, and ships it in the tarball", () => {
    const manifest = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as {
      readonly bin?: Record<string, string>
      readonly files?: ReadonlyArray<string>
    }

    // The imported `flows` bin is gone. `smthrs` is the primary spelling and
    // `smithers` stays as an alias; both names run the same shim.
    expect(manifest.bin).toEqual({ smithers: "./bin/smithers.mjs", smthrs: "./bin/smithers.mjs" })
    expect(manifest.files).toContain("bin/**/*.mjs")
  })

  it("runs the built entry when dist is present, and leaves src alone", () => {
    // The packaged install: a tarball ships `dist/esm/bin.js` beside `src`,
    // and the shim must run the build. Staging the build here rather than
    // gating on `existsSync(dist)` is the point. `dist` is gitignored, so the
    // gated form skipped in every fresh clone and in this worktree, which is
    // no pin at all. The marker proves which entry ran, where asserting
    // `--version` could not: both entries print the same version.
    const root = mkdtempSync(temporaryDirectoryPrefix)
    try {
      cpSync(binDirectory, join(root, "bin"), { recursive: true })
      symlinkSync(join(packageRoot, "src"), join(root, "src"), "dir")
      mkdirSync(join(root, "dist", "esm"), { recursive: true })
      writeFileSync(join(root, "dist", "esm", "bin.js"), "process.stdout.write(\"built entry ran\\n\")\n")

      const result = spawnNodeSync([join(root, "bin", "smithers.mjs"), "--version"], {
        cwd: root,
        encoding: "utf8",
        timeout: 180_000
      })

      expect(result.error).toBeUndefined()
      expect(result.status).toBe(0)
      expect(result.stdout).toContain("built entry ran")
      // `src/bin.ts` is right there and must not have run: an installed CLI
      // that type-stripped its own sources would be running unbuilt code.
      expect(result.stdout).not.toContain(Version.packageVersion)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  /**
   * A published install: `dist/bundle/bin.js` beside `dist/esm`. The staged
   * bundle is a marker that also proves what the shim sets up before it: an
   * import the bundle leaves outside resolves from the package that imports
   * it, and Node keeps compiled code between starts.
   */
  const stageInstallation = (root: string, minimum?: string): void => {
    cpSync(binDirectory, join(root, "bin"), { recursive: true })
    mkdirSync(join(root, "dist", "esm", "internal"), { recursive: true })
    mkdirSync(join(root, "dist", "bundle"), { recursive: true })
    const nodeVersion = stripTypeScriptTypes(
      readFileSync(join(packageRoot, "src", "internal", "NodeVersion.ts"), "utf8")
    )
    writeFileSync(
      join(root, "dist", "esm", "internal", "NodeVersion.js"),
      minimum === undefined ? nodeVersion : nodeVersion.replace(/minimum = "[^"]+"/, `minimum = "${minimum}"`)
    )
    writeFileSync(join(root, "dist", "esm", "bin.js"), "process.stdout.write(\"separate modules ran\\n\")\n")
    writeFileSync(join(root, "dist", "esm", "Version.js"), "export const packageVersion = \"9.8.7-staged\"\n")
    writeFileSync(
      join(root, "dist", "bundle", "bin.js"),
      [
        "import { getCompileCacheDir } from \"node:module\"",
        "import inner from \"smthrs-from:outer!inner\"",
        "process.stdout.write(`one file ran with ${inner}, compile cache ${getCompileCacheDir() === undefined ? \"off\" : \"on\"}\\n`)"
      ].join("\n") + "\n"
    )
    const inner = join(root, "node_modules", "outer", "node_modules", "inner")
    mkdirSync(inner, { recursive: true })
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "@smthrs/cli", type: "module" }))
    writeFileSync(join(root, "node_modules", "outer", "package.json"), JSON.stringify({ name: "outer" }))
    writeFileSync(join(inner, "package.json"), JSON.stringify({ name: "inner", type: "module", exports: "./index.js" }))
    writeFileSync(join(inner, "index.js"), "export default \"the importer's own inner\"\n")
  }

  /**
   * Starts the staged installation with an environment of its own. The suite
   * turns compiled-code caching off in the children it measures, and these
   * cases are about what the launcher does with it on, so nothing of the
   * suite's own caching reaches them.
   */
  const startStaged = (
    root: string,
    environment: Readonly<Record<string, string>> = { NODE_COMPILE_CACHE: join(root, "compile-cache") },
    args: ReadonlyArray<string> = ["--help"]
  ) => {
    mkdirSync(join(root, "tmp"), { recursive: true })
    return spawnSync(process.execPath, [join(root, "bin", "smithers.mjs"), ...args], {
      cwd: root,
      encoding: "utf8",
      timeout: 180_000,
      env: { PATH: process.env["PATH"] ?? "", HOME: root, TMPDIR: join(root, "tmp"), ...environment }
    })
  }

  /** The launcher's own directory of compiled code, under the staged temporary directory. */
  const ownCompiledCode = (root: string): string =>
    join(root, "tmp", `smthrs-compile-cache-${process.getuid?.() ?? "user"}`)

  const filesIn = (directory: string): ReadonlyArray<string> =>
    existsSync(directory)
      ? readdirSync(directory, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((
        entry
      ) => entry.name)
      : []

  it("runs the one file when the installation has it", () => {
    const root = mkdtempSync(temporaryDirectoryPrefix)
    try {
      stageInstallation(root)
      const result = startStaged(root)
      expect(result.error).toBeUndefined()
      expect(result.status, result.stderr).toBe(0)
      expect(result.stdout).toBe("one file ran with the importer's own inner, compile cache on\n")
      expect(readdirSync(join(root, "compile-cache")).length).toBeGreaterThan(0)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("keeps compiled code in a directory of its own when the person names none", () => {
    const root = mkdtempSync(temporaryDirectoryPrefix)
    try {
      stageInstallation(root)
      const result = startStaged(root, {})
      expect(result.status, result.stderr).toBe(0)
      expect(result.stdout).toBe("one file ran with the importer's own inner, compile cache on\n")
      expect(filesIn(ownCompiledCode(root)).length).toBeGreaterThan(0)
      expect(existsSync(join(root, "compile-cache"))).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  // The temporary directory is shared by every account on the machine, and
  // Node runs the compiled code it finds, so the launcher's directory is one
  // only this account can write. Accounts and modes are POSIX.
  it.skipIf(process.platform === "win32")("makes its own directory of compiled code private to the account", () => {
    const root = mkdtempSync(temporaryDirectoryPrefix)
    try {
      stageInstallation(root)
      expect(startStaged(root, {}).status).toBe(0)
      expect(statSync(ownCompiledCode(root)).mode & 0o777).toBe(0o700)
      // The next start reads what this one kept.
      const kept = filesIn(ownCompiledCode(root))
      const result = startStaged(root, {})
      expect(result.stdout).toBe("one file ran with the importer's own inner, compile cache on\n")
      expect(filesIn(ownCompiledCode(root))).toEqual(kept)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === "win32")(
    "empties a directory of its own that other accounts could write, and makes it private",
    () => {
      const root = mkdtempSync(temporaryDirectoryPrefix)
      try {
        stageInstallation(root)
        const planted = join(ownCompiledCode(root), "left-by-anyone")
        mkdirSync(ownCompiledCode(root), { recursive: true })
        writeFileSync(planted, "compiled")
        // `chmod`, not the mode `mkdir` takes: the umask clears bits from that one.
        chmodSync(ownCompiledCode(root), 0o777)
        const result = startStaged(root, {})
        expect(result.status, result.stderr).toBe(0)
        expect(result.stdout).toBe("one file ran with the importer's own inner, compile cache on\n")
        expect(existsSync(planted)).toBe(false)
        expect(statSync(ownCompiledCode(root)).mode & 0o777).toBe(0o700)
        expect(filesIn(ownCompiledCode(root)).length).toBeGreaterThan(0)
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    }
  )

  it("keeps no compiled code where a link or a file holds its directory's name, and leaves both alone", () => {
    const root = mkdtempSync(temporaryDirectoryPrefix)
    try {
      stageInstallation(root)
      mkdirSync(join(root, "tmp"), { recursive: true })
      const elsewhere = join(root, "someone-elses")
      mkdirSync(elsewhere)
      symlinkSync(elsewhere, ownCompiledCode(root))
      const linked = startStaged(root, {})
      expect(linked.status, linked.stderr).toBe(0)
      expect(linked.stdout).toBe("one file ran with the importer's own inner, compile cache off\n")
      expect(lstatSync(ownCompiledCode(root)).isSymbolicLink()).toBe(true)
      expect(readdirSync(elsewhere)).toEqual([])

      rmSync(ownCompiledCode(root))
      writeFileSync(ownCompiledCode(root), "not a directory")
      const file = startStaged(root, {})
      expect(file.status, file.stderr).toBe(0)
      expect(file.stdout).toBe("one file ran with the importer's own inner, compile cache off\n")
      expect(readFileSync(ownCompiledCode(root), "utf8")).toBe("not a directory")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("retains compiled checkout modules across repeated CI commands and a bundled launch", () => {
    const root = mkdtempSync(temporaryDirectoryPrefix)
    try {
      stageInstallation(root)
      const tmp = join(root, "tmp")
      const env = {
        PATH: process.env["PATH"],
        HOME: root,
        TMPDIR: tmp,
        TEMP: tmp,
        TMP: tmp,
        VIBELANG_CACHE_DIR: process.env["VIBELANG_CACHE_DIR"]
      }
      mkdirSync(tmp)
      const start = () => {
        const result = spawnSync(process.execPath, [join(binDirectory, "smithers.mjs"), "ci", "--help"], {
          cwd: root,
          encoding: "utf8",
          timeout: 180_000,
          env
        })
        expect(result.status, result.stderr).toBe(0)
        return result.stdout
      }
      const first = start()
      const directory = readdirSync(tmp).find((name) => name.startsWith("smthrs-") && name.includes("compile-cache-"))
      expect(directory).toBeDefined()
      const cache = join(tmp, directory!)
      // A checkout loads thousands of modules. Keep the test meaningful if the graph shrinks.
      for (let i = filesIn(cache).length; i <= 512; i++) writeFileSync(join(cache, `module-${i}`), "")
      const marker = join(cache, "first-start")
      writeFileSync(marker, "")
      expect(start()).toBe(first)
      expect(existsSync(marker)).toBe(true)
      expect(startStaged(root, { TMP: tmp, TEMP: tmp }).status).toBe(0)
      expect(existsSync(marker)).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("empties its own directory of compiled code once it holds more than 512 files", () => {
    // Each start leaves a few files no later start reads: a workspace's
    // declaration files are compiled under a new address every time.
    const root = mkdtempSync(temporaryDirectoryPrefix)
    try {
      stageInstallation(root)
      const stale = join(ownCompiledCode(root), "left-by-earlier-starts")
      mkdirSync(stale, { recursive: true })
      for (let index = 0; index < 512; index++) writeFileSync(join(stale, `module-${index}`), "compiled")
      // 512 files and one directory: one more than the limit.
      expect(startStaged(root, {}).status).toBe(0)
      expect(existsSync(stale)).toBe(false)
      const kept = filesIn(ownCompiledCode(root))
      expect(kept.length).toBeGreaterThan(0)
      expect(kept.length).toBeLessThan(16)

      // Under the limit nothing is removed.
      mkdirSync(stale, { recursive: true })
      for (let index = 0; index < 256; index++) writeFileSync(join(stale, `module-${index}`), "compiled")
      expect(startStaged(root, {}).status).toBe(0)
      expect(filesIn(stale).length).toBe(256)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("leaves a directory the person named alone, however much it holds", () => {
    const root = mkdtempSync(temporaryDirectoryPrefix)
    try {
      stageInstallation(root)
      const named = join(root, "compile-cache", "theirs")
      mkdirSync(named, { recursive: true })
      for (let index = 0; index < 600; index++) writeFileSync(join(named, `module-${index}`), "compiled")
      expect(startStaged(root).status).toBe(0)
      expect(filesIn(named).length).toBe(600)
      expect(existsSync(ownCompiledCode(root))).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("keeps no compiled code when NODE_DISABLE_COMPILE_CACHE asks for none", () => {
    const root = mkdtempSync(temporaryDirectoryPrefix)
    try {
      stageInstallation(root)
      const result = startStaged(root, { NODE_DISABLE_COMPILE_CACHE: "1" })
      expect(result.status, result.stderr).toBe(0)
      expect(result.stdout).toBe("one file ran with the importer's own inner, compile cache off\n")
      expect(existsSync(ownCompiledCode(root))).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("answers --version alone from the manifest, without loading the program or keeping compiled code", () => {
    const root = mkdtempSync(temporaryDirectoryPrefix)
    try {
      stageInstallation(root)
      const result = startStaged(root, {}, ["--version"])
      expect(result.status, result.stderr).toBe(0)
      expect(result.stdout).toBe("9.8.7-staged\n")
      expect(result.stderr).toBe("")
      expect(existsSync(ownCompiledCode(root))).toBe(false)
      // With anything beside it, the flag is the program's to answer.
      expect(startStaged(root, {}, ["--version", "--json"]).stdout).toContain("one file ran")
      expect(existsSync(ownCompiledCode(root))).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("runs the separate modules on a Node older than the supported one, so their entry can refuse it by name", () => {
    // The bundle names every Node builtin the program uses when it loads, and
    // an older Node may lack one. The staged installation asks for a Node no
    // host has, which is how this Node stands in for an old one.
    const root = mkdtempSync(temporaryDirectoryPrefix)
    try {
      stageInstallation(root, "999.0.0")
      const result = startStaged(root)
      expect(result.status, result.stderr).toBe(0)
      expect(result.stdout).toBe("separate modules ran\n")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("compiles a checkout's VibeLang once, whatever TMPDIR a start has", () => {
    // The real compiler, behind a script that records each run of it.
    const root = mkdtempSync(temporaryDirectoryPrefix)
    try {
      const runs = join(root, "compiler-runs.log")
      const compiler = join(root, "vibelang")
      const real = execFileSync(process.execPath, [
        "--input-type=module",
        "-e",
        "const { findBinary } = await import(\"vibelang/binary\"); console.log(findBinary())"
      ], { cwd: packageRoot, encoding: "utf8" }).trim()
      writeFileSync(compiler, `#!/bin/sh\necho "$*" >> '${runs}'\nexec '${real}' "$@"\n`, { mode: 0o755 })
      const start = (name: string) => {
        const temporary = join(root, name)
        mkdirSync(temporary)
        const { VIBELANG_CACHE_DIR: _named, ...environment } = process.env
        const result = spawnSync(process.execPath, [join(packageRoot, "bin", "smithers.mjs"), "--help"], {
          cwd: root,
          encoding: "utf8",
          timeout: 600_000,
          env: { ...environment, TMPDIR: temporary, VIBELANG_BINARY: compiler }
        })
        expect(result.status, result.stderr).toBe(0)
        return existsSync(runs)
          ? readFileSync(runs, "utf8").split("\n").filter((line) => line.includes("--project-emit")).length
          : 0
      }
      const first = start("first")
      expect(start("second")).toBe(first)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }, 1_300_000)

  it("runs the working-tree source when dist is absent", () => {
    // The development path `packages/smithers/test/support/check-local-smithers.mjs` requires: a fresh
    // checkout has no `dist`, and `pnpm exec smithers` must still run the code
    // under edit rather than a published build. The shim is copied into a
    // package root that has `src` and no `dist`, which is exactly that shape.
    const root = mkdtempSync(temporaryDirectoryPrefix)
    try {
      // The whole directory, not just the entry: the shim imports its
      // sibling helpers, and copying one file made this case fail the moment a
      // second one appeared.
      cpSync(binDirectory, join(root, "bin"), { recursive: true })
      symlinkSync(join(packageRoot, "src"), join(root, "src"), "dir")
      expect(existsSync(join(root, "dist"))).toBe(false)

      const result = spawnNodeSync([join(root, "bin", "smithers.mjs"), "--version"], {
        cwd: root,
        encoding: "utf8",
        timeout: 180_000
      })

      expect(result.error).toBeUndefined()
      expect(result.status).toBe(0)
      expect(result.stdout).toContain(Version.packageVersion)
      // Type stripping is stable on Node 26, so a development invocation
      // prints no experimental warning ahead of its output.
      expect(result.stderr).not.toContain("Type Stripping")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
