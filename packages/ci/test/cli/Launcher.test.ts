/**
 * Regression tests for the `smithers-ci` npm launcher (`bin/smithers-ci.mjs`),
 * bundle origin hooks (`bin/bundle-origin.mjs`), compile cache, optional native
 * standalone binary discovery/fallback, and standalone Bun restart argv
 * (`src/cli/Restart.ts`).
 */
import { execFileSync, spawnSync } from "node:child_process"
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { afterAll, describe, expect, it } from "vitest"
import { caches, handed, own, type Program, restartArgv, split, taken } from "../../src/cli/Restart.ts"

const packageRoot = fileURLToPath(new URL("../..", import.meta.url))
const launcherPath = join(packageRoot, "bin", "smithers-ci.mjs")
const bundleOriginPath = join(packageRoot, "bin", "bundle-origin.mjs")
const launcherModuleUrl = pathToFileURL(launcherPath).href
const bundleOriginModuleUrl = pathToFileURL(bundleOriginPath).href

interface LauncherModule {
  readonly nativeProvenCommands: ReadonlySet<string>
  readonly isNativeEligibleCommand: (args: ReadonlyArray<string>) => boolean
  readonly satisfiesNode: (version: unknown, minimum?: readonly [number, number, number]) => boolean
  readonly ownCompiledCode: (options?: {
    readonly base?: string
    readonly account?: number | undefined
    readonly limit?: number
  }) => string | undefined
  readonly keepCompiledCode: (options?: {
    readonly env?: Readonly<Record<string, string | undefined>>
    readonly enable?: ((directory?: string) => unknown) | null | undefined
    readonly ownDirectory?: () => string | undefined
  }) => string | undefined
  readonly checkoutOf: (directory: string) => string
  readonly detectLinuxLibc: (options?: {
    readonly readFile?: (path: string) => string
    readonly exists?: (path: string) => boolean
    readonly glibcVersion?: () => unknown
  }) => "glibc" | "musl" | undefined
  readonly detectAvx2: (options?: {
    readonly platform?: string
    readonly arch?: string
    readonly readFile?: (path: string) => string
    readonly sysctl?: () => string
  }) => boolean
  readonly nativeBinaryPackages: (options?: {
    readonly platform?: string
    readonly arch?: string
    readonly libc?: "glibc" | "musl" | null | undefined
    readonly hasAvx2?: boolean | (() => boolean) | undefined
  }) => Array<string>
  readonly resolveNativeBinary: (options?: {
    readonly args: ReadonlyArray<string>
    readonly checkout?: boolean
    readonly cwd?: string
    readonly env?: Readonly<Record<string, string | undefined>>
    readonly platform?: string
    readonly arch?: string
    readonly libc?: "glibc" | "musl" | null | undefined
    readonly hasAvx2?: boolean | undefined
    readonly ownManifestPath?: string
    readonly resolvePackage?: (specifier: string) => string
  }) => string | undefined
  readonly execNativeBinary: (
    binary: string,
    args: ReadonlyArray<string>,
    env?: Readonly<Record<string, string | undefined>>,
    options?: {
      readonly execve?:
        | ((file: string, argv: ReadonlyArray<string>, env: Record<string, string>) => void)
        | null
        | undefined
      readonly spawnChild?: unknown
    }
  ) => Promise<number | undefined>
  readonly canUseBundle: (options?: {
    readonly checkout?: boolean
    readonly versions?: Readonly<Record<string, string | undefined>>
    readonly registerHooks?: unknown
    readonly environment?: Readonly<Record<string, string | undefined>>
    readonly bundlePath?: string
    readonly originPath?: string
  }) => boolean
}

interface BundleOriginModule {
  readonly packageRoot: (bundleUrl: string, chain: ReadonlyArray<string>) => string
  readonly originFile: (bundleUrl: string, chain: ReadonlyArray<string>, path: string) => string
  readonly resolveHooks: (bundleUrl: string) => {
    readonly resolve: (
      specifier: string,
      context: { readonly conditions?: ReadonlyArray<string>; readonly parentURL?: string },
      nextResolve: (
        specifier: string,
        context: { readonly conditions?: ReadonlyArray<string>; readonly parentURL?: string }
      ) => { readonly url: string; readonly shortCircuit?: boolean }
    ) => { readonly url: string; readonly shortCircuit?: boolean }
  }
  readonly resolveFrom: (parentURL: string, specifier: string, resolve: (probe: string) => string) => string
}

const loadLauncher = async (): Promise<LauncherModule> => (await import(launcherModuleUrl)) as LauncherModule
const loadBundleOrigin = async (): Promise<BundleOriginModule> =>
  (await import(bundleOriginModuleUrl)) as BundleOriginModule

const made: Array<string> = []
const tempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  made.push(dir)
  return dir
}
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true })
})

/** Creates a minimal committed git repository with one npm test script and one workflow job. */
const makeGitFixture = (): string => {
  const repo = realpathSync(tempDir("smithers-ci-launcher-repo-"))
  mkdirSync(join(repo, ".github", "workflows"), { recursive: true })
  const pkg = {
    name: "launcher-fixture",
    version: "1.0.0",
    scripts: { test: "node -e 'process.exit(0)'" }
  }
  writeFileSync(join(repo, "package.json"), `${JSON.stringify(pkg, null, 2)}\n`)
  writeFileSync(
    join(repo, ".github", "workflows", "ci.yml"),
    [
      "name: CI",
      "on: push",
      "jobs:",
      "  test:",
      "    runs-on: ubuntu-latest",
      "    steps:",
      "      - uses: actions/checkout@v4",
      "      - run: npm test",
      ""
    ].join("\n")
  )
  const gitEnv = {
    PATH: process.env["PATH"] ?? "/usr/bin:/bin",
    HOME: repo,
    GIT_AUTHOR_NAME: "launcher-test",
    GIT_AUTHOR_EMAIL: "launcher@example.com",
    GIT_COMMITTER_NAME: "launcher-test",
    GIT_COMMITTER_EMAIL: "launcher@example.com"
  }
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo, env: gitEnv })
  execFileSync("git", ["add", "."], { cwd: repo, env: gitEnv })
  execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: repo, env: gitEnv })
  return repo
}

/** Stages a synthetic installed `smithers-ci` layout with separate bundle and ESM markers. */
const stageSyntheticInstall = (options: {
  readonly version?: string
  readonly withBundle?: boolean
  readonly bundleSource?: string
  readonly withOrigin?: boolean
} = {}) => {
  const root = tempDir("smithers-ci-synth-install-")
  const installed = join(root, "node_modules", "smithers-ci")
  const binDir = join(installed, "bin")
  const esmCli = join(installed, "dist", "esm", "cli")
  const bundleDir = join(installed, "dist", "bundle")
  mkdirSync(binDir, { recursive: true })
  mkdirSync(esmCli, { recursive: true })
  cpSync(launcherPath, join(binDir, "smithers-ci.mjs"))
  if (options.withOrigin !== false) cpSync(bundleOriginPath, join(binDir, "bundle-origin.mjs"))
  const manifest = options.version === undefined
    ? { name: "smithers-ci", type: "module" }
    : { name: "smithers-ci", version: options.version, type: "module" }
  writeFileSync(join(installed, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`)
  // Exercise the actual restart logic even in clean checkouts with no dist directory.
  const restart = pathToFileURL(join(packageRoot, "src", "cli", "Restart.ts")).href
  writeFileSync(join(esmCli, "Restart.js"), `export { own } from ${JSON.stringify(restart)}\n`)
  writeFileSync(join(esmCli, "Signals.js"), "export const listenTo = () => () => () => {}\n")
  writeFileSync(
    join(esmCli, "main.js"),
    [
      "export const main = async (args, cwd, environment) => {",
      "  const payload = {",
      "    mode: 'esm',",
      "    args,",
      "    cwd,",
      "    secret: environment.TEST_SECRET ?? null,",
      "    inProcEnv: process.env.TEST_SECRET ?? null",
      "  }",
      "  process.stdout.write(JSON.stringify(payload) + '\\n')",
      "  return 0",
      "}",
      ""
    ].join("\n")
  )
  writeFileSync(
    join(esmCli, "Saved.js"),
    [
      "export const runSaved = async (args, cwd) => {",
      "  process.stdout.write(JSON.stringify({ mode: 'saved', args, cwd }) + '\\n')",
      "  return 0",
      "}",
      ""
    ].join("\n")
  )
  if (options.withBundle !== false) {
    mkdirSync(bundleDir, { recursive: true })
    writeFileSync(
      join(bundleDir, "cli.js"),
      options.bundleSource ?? [
        "export const runBundled = async (args, cwd, environment) => {",
        "  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {",
        "    process.stdout.write('bundled help\\n')",
        "    return 0",
        "  }",
        "  const payload = {",
        "    mode: 'bundle',",
        "    args,",
        "    cwd,",
        "    secret: environment.TEST_SECRET ?? null,",
        "    inProcEnv: process.env.TEST_SECRET ?? null",
        "  }",
        "  process.stdout.write(JSON.stringify(payload) + '\\n')",
        "  return 0",
        "}",
        ""
      ].join("\n")
    )
  }
  return { root, installed, bin: join(binDir, "smithers-ci.mjs") }
}

describe("Restart.ts standalone Bun argv and compile cache variables", () => {
  it("preserves NODE_DISABLE_COMPILE_CACHE across environment splits", () => {
    expect(caches).toContain("NODE_DISABLE_COMPILE_CACHE")
    expect(split({ NODE_DISABLE_COMPILE_CACHE: "1", SECRET: "x" }, "linux")).toEqual({
      short: { NODE_DISABLE_COMPILE_CACHE: "1" },
      withheld: { SECRET: "x" }
    })
    expect(split({ node_disable_compile_cache: "1" }, "win32")).toEqual({
      short: { node_disable_compile_cache: "1" },
      withheld: {}
    })
  })

  it("drops embedded Bun virtual entrypoints and execArgv on standalone restart while preserving script restarts", () => {
    const base: Omit<Program, "versions" | "argv" | "execPath" | "execArgv"> = { env: {}, platform: "linux" }

    // Standard Node script invocation keeps execArgv and script path.
    expect(
      restartArgv({
        ...base,
        execPath: "/usr/bin/node",
        execArgv: ["--no-warnings"],
        argv: ["/usr/bin/node", "/opt/smithers-ci/bin/smithers-ci.mjs", "inventory", "--json"],
        versions: { node: "24.22.3" }
      })
    ).toEqual(["/usr/bin/node", "--no-warnings", "/opt/smithers-ci/bin/smithers-ci.mjs", "inventory", "--json"])

    // Missing versions keeps script argv intact.
    expect(
      restartArgv({
        ...base,
        execPath: "/usr/bin/node",
        execArgv: [],
        argv: ["/usr/bin/node", "/$bunfs/root/script.mjs", "inventory"]
      })
    ).toEqual(["/usr/bin/node", "/$bunfs/root/script.mjs", "inventory"])

    // Node with a literal /$bunfs/ path is not treated as a Bun standalone executable.
    expect(
      restartArgv({
        ...base,
        execPath: "/usr/bin/node",
        execArgv: ["--no-warnings"],
        argv: ["/usr/bin/node", "/$bunfs/root/script.mjs", "inventory"],
        versions: { node: "24.22.3" }
      })
    ).toEqual(["/usr/bin/node", "--no-warnings", "/$bunfs/root/script.mjs", "inventory"])

    // Bun running an external JS script keeps execArgv and script path.
    expect(
      restartArgv({
        ...base,
        execPath: "/usr/local/bin/bun",
        execArgv: ["--smol"],
        argv: ["/usr/local/bin/bun", "/opt/smithers-ci/bin/smithers-ci.mjs", "inventory", "--json"],
        versions: { bun: "1.4.5", node: "24.3.0" }
      })
    ).toEqual(["/usr/local/bin/bun", "--smol", "/opt/smithers-ci/bin/smithers-ci.mjs", "inventory", "--json"])

    // Bun with no argv[1] returns execPath and execArgv without crashing.
    expect(
      restartArgv({
        ...base,
        execPath: "/opt/smithers-ci",
        execArgv: ["--smol"],
        argv: ["bun"],
        versions: { bun: "1.4.5" }
      })
    ).toEqual(["/opt/smithers-ci", "--smol"])

    // POSIX standalone compiled Bun executable drops /$bunfs/... and execArgv.
    expect(
      restartArgv({
        ...base,
        execPath: "/opt/ci-darwin-arm64/bin/smithers-ci",
        execArgv: ["--smol"],
        argv: ["bun", "/$bunfs/root/smithers-ci-native.ts", "inventory", "--json"],
        versions: { bun: "1.4.5", node: "24.3.0" }
      })
    ).toEqual(["/opt/ci-darwin-arm64/bin/smithers-ci", "inventory", "--json"])

    // Windows standalone compiled Bun virtual paths drop drive:\~BUN\... and drive:/~BUN/... too.
    expect(
      restartArgv({
        ...base,
        platform: "win32",
        execPath: "C:\\smithers-ci.exe",
        execArgv: ["--smol"],
        argv: ["bun", "B:\\~BUN\\root\\smithers-ci-native.ts", "inventory", "--json"],
        versions: { bun: "1.4.5" }
      })
    ).toEqual(["C:\\smithers-ci.exe", "inventory", "--json"])
    expect(
      restartArgv({
        ...base,
        platform: "win32",
        execPath: "C:\\smithers-ci.exe",
        execArgv: [],
        argv: ["bun", "B:/~BUN/root/smithers-ci-native.ts", "inventory"],
        versions: { bun: "1.4.5" }
      })
    ).toEqual(["C:\\smithers-ci.exe", "inventory"])
  })

  it("hands withheld variables across execve with clean standalone Bun argv", async () => {
    const calls: Array<{
      readonly file: string
      readonly args: ReadonlyArray<string>
      readonly env: Record<string, string>
    }> = []
    let piped: Readonly<Record<string, string>> = {}
    const env: Record<string, string | undefined> = { PATH: "/usr/bin:/bin", GITHUB_TOKEN: "secret-123" }
    const program: Program = {
      env,
      platform: "darwin",
      execPath: "/opt/smithers-ci-native",
      execArgv: ["--smol"],
      argv: ["bun", "/$bunfs/root/smithers-ci-native.ts", "inventory", "--json"],
      versions: { bun: "1.4.5" },
      execve: (file, args, nextEnv) => {
        calls.push({ file, args, env: nextEnv })
        piped = taken(nextEnv[handed] ?? "")
      }
    }

    const whole = await own(program)
    expect(whole).toEqual({ PATH: "/usr/bin:/bin", GITHUB_TOKEN: "secret-123" })
    expect(env).toEqual({ PATH: "/usr/bin:/bin" })
    expect(calls).toHaveLength(1)
    expect(calls[0]?.file).toBe("/opt/smithers-ci-native")
    expect(calls[0]?.args).toEqual(["/opt/smithers-ci-native", "inventory", "--json"])
    expect(calls[0]?.env["GITHUB_TOKEN"]).toBeUndefined()
    expect(piped).toEqual({ GITHUB_TOKEN: "secret-123" })
  })
})

describe("bin/bundle-origin.mjs", () => {
  it("resolves package roots, origin files, smthrs-from hooks, and import.meta.resolve parents", async () => {
    const origin = await loadBundleOrigin()
    const root = tempDir("smithers-ci-origin-")
    const pkg = join(root, "node_modules", "smithers-ci")
    const depA = join(pkg, "node_modules", "dep-a")
    const depB = join(depA, "node_modules", "dep-b")
    mkdirSync(join(pkg, "dist", "bundle"), { recursive: true })
    mkdirSync(depB, { recursive: true })
    writeFileSync(join(pkg, "package.json"), "{\"name\":\"smithers-ci\",\"type\":\"module\"}\n")
    writeFileSync(join(depA, "package.json"), "{\"name\":\"dep-a\",\"main\":\"index.cjs\"}\n")
    writeFileSync(join(depA, "index.cjs"), "module.exports = 1\n")
    writeFileSync(join(depB, "package.json"), "{\"name\":\"dep-b\",\"main\":\"entry.cjs\"}\n")
    writeFileSync(join(depB, "entry.cjs"), "module.exports = 2\n")

    const cliUrl = pathToFileURL(join(pkg, "dist", "bundle", "cli.js")).href
    const chunkUrl = pathToFileURL(join(pkg, "dist", "bundle", "chunk-main-1234.js")).href

    expect(origin.packageRoot(cliUrl, [])).toBe(realpathSync(pkg))
    expect(origin.packageRoot(chunkUrl, [])).toBe(realpathSync(pkg))
    expect(origin.packageRoot(cliUrl, ["dep-a"])).toBe(realpathSync(depA))
    expect(origin.packageRoot(chunkUrl, ["dep-a", "dep-b"])).toBe(realpathSync(depB))
    expect(origin.originFile(cliUrl, ["dep-a"], "index.cjs")).toBe(join(realpathSync(depA), "index.cjs"))
    expect(() => origin.packageRoot(cliUrl, ["no-such-package-xyz"])).toThrow("Reinstall smithers-ci.")

    const hooks = origin.resolveHooks(cliUrl)
    const seen: Array<{ readonly specifier: string; readonly parentURL?: string }> = []
    const nextResolve = (
      specifier: string,
      context: { readonly conditions?: ReadonlyArray<string>; readonly parentURL?: string }
    ) => {
      seen.push({ specifier, ...(context.parentURL === undefined ? {} : { parentURL: context.parentURL }) })
      return { url: `resolved:${specifier}` }
    }

    // Non-matching and malformed specifiers pass straight through.
    expect(hooks.resolve("plain-pkg", {}, nextResolve)).toEqual({ url: "resolved:plain-pkg" })
    expect(hooks.resolve("smthrs-from:no-separator", {}, nextResolve)).toEqual({
      url: "resolved:smthrs-from:no-separator"
    })
    // ESM resolution delegates to nextResolve with the chain package's package.json as parentURL.
    expect(hooks.resolve("smthrs-from:dep-a!dep-b", {}, nextResolve)).toEqual({ url: "resolved:dep-b" })
    expect(seen.at(-1)?.parentURL).toBe(pathToFileURL(join(realpathSync(depA), "package.json")).href)
    // Empty chain resolves from smithers-ci itself.
    expect(hooks.resolve("smthrs-from:!dep-a", {}, nextResolve)).toEqual({ url: "resolved:dep-a" })
    expect(seen.at(-1)?.parentURL).toBe(pathToFileURL(join(realpathSync(pkg), "package.json")).href)
    // CommonJS require resolves directly via createRequire from the chain package.
    const required = hooks.resolve("smthrs-from:dep-a!dep-b", { conditions: ["require"] }, nextResolve)
    const entryUrl = pathToFileURL(join(realpathSync(depB), "entry.cjs")).href
    expect(required).toEqual({ url: entryUrl, shortCircuit: true })

    // resolveFrom uses the supplied parentURL, including for missing files.
    const parent = pathToFileURL(join(realpathSync(depA), "index.cjs")).href
    expect(origin.resolveFrom(parent, "./missing.js", (probe) => import.meta.resolve(probe))).toBe(
      pathToFileURL(join(realpathSync(depA), "missing.js")).href
    )
  })
})

describe("launcher compile cache, Node version and bundle gating", () => {
  it("checks minimum Node version and bundle eligibility", async () => {
    const launcher = await loadLauncher()
    expect(launcher.satisfiesNode("22.19.0")).toBe(true)
    expect(launcher.satisfiesNode("v24.22.3")).toBe(true)
    expect(launcher.satisfiesNode("26.4.1")).toBe(true)
    expect(launcher.satisfiesNode("22.18.9")).toBe(false)
    expect(launcher.satisfiesNode("20.19.0")).toBe(false)
    expect(launcher.satisfiesNode("not-a-version")).toBe(false)
    expect(launcher.satisfiesNode(undefined)).toBe(false)

    const dir = tempDir("smithers-ci-bundle-gate-")
    const bundlePath = join(dir, "cli.js")
    const originPath = join(dir, "bundle-origin.mjs")
    writeFileSync(bundlePath, "export const runBundled = async () => 0\n")
    writeFileSync(originPath, "export const resolveHooks = () => ({})\n")
    const valid = {
      checkout: false,
      versions: { node: "24.22.3" },
      registerHooks: () => ({ deregister: () => {} }),
      environment: {},
      bundlePath,
      originPath
    }
    expect(launcher.canUseBundle(valid)).toBe(true)
    expect(launcher.canUseBundle({ ...valid, checkout: true })).toBe(false)
    expect(launcher.canUseBundle({ ...valid, versions: { node: "24.22.3", bun: "1.4.5" } })).toBe(false)
    expect(launcher.canUseBundle({ ...valid, versions: { node: "22.18.0" } })).toBe(false)
    expect(launcher.canUseBundle({ ...valid, registerHooks: null })).toBe(false)
    expect(launcher.canUseBundle({ ...valid, environment: { SMITHERS_CI_DISABLE_BUNDLE: "1" } })).toBe(false)
    expect(launcher.canUseBundle({ ...valid, bundlePath: join(dir, "missing.js") })).toBe(false)
    expect(launcher.canUseBundle({ ...valid, originPath: join(dir, "missing-origin.mjs") })).toBe(false)
  })

  it("manages private compile cache directories safely and honors disable/override env vars", async () => {
    const launcher = await loadLauncher()
    const base = tempDir("smithers-ci-cache-")
    const uid = process.getuid?.()

    // Creates private 0700 directory and reuses it.
    const created = launcher.ownCompiledCode({ base, account: uid, limit: 3 })
    expect(created).toBe(join(base, `smithers-ci-compile-cache-${uid ?? "user"}`))
    expect(statSync(created!).mode & 0o777).toBe(0o700)
    expect(launcher.ownCompiledCode({ base, account: uid, limit: 3 })).toBe(created)

    // Refuses directories owned by a different account.
    if (uid !== undefined) {
      mkdirSync(join(base, `smithers-ci-compile-cache-${uid + 9999}`), { mode: 0o700 })
      expect(launcher.ownCompiledCode({ base, account: uid + 9999 })).toBeUndefined()
    }

    // Recreates a directory if permissions become group/world writable.
    if (uid !== undefined) {
      chmodSync(created!, 0o777)
      expect(launcher.ownCompiledCode({ base, account: uid, limit: 3 })).toBe(created)
      expect(statSync(created!).mode & 0o022).toBe(0)
    }

    // Resets the directory when file count exceeds the limit.
    for (let index = 0; index < 4; index++) writeFileSync(join(created!, `f-${index}`), "x")
    expect(launcher.ownCompiledCode({ base, account: uid, limit: 3 })).toBe(created)
    expect(existsSync(join(created!, "f-0"))).toBe(false)

    // Refuses a symlink at the cache directory path without touching its target.
    const symlinkBase = tempDir("smithers-ci-cache-link-")
    const target = join(symlinkBase, "victim")
    mkdirSync(target, { mode: 0o700 })
    writeFileSync(join(target, "keep"), "safe")
    symlinkSync(target, join(symlinkBase, `smithers-ci-compile-cache-${uid ?? "user"}`))
    expect(launcher.ownCompiledCode({ base: symlinkBase, account: uid })).toBeUndefined()
    expect(readFileSync(join(target, "keep"), "utf8")).toBe("safe")

    // keepCompiledCode respects disable, explicit override, private default, and absent API.
    const calls: Array<string | undefined> = []
    const enable = (dir?: string) => calls.push(dir)
    expect(launcher.keepCompiledCode({ env: { NODE_DISABLE_COMPILE_CACHE: "1" }, enable })).toBeUndefined()
    expect(calls).toEqual([])
    expect(launcher.keepCompiledCode({ env: { NODE_COMPILE_CACHE: "/custom/cache" }, enable })).toBe("/custom/cache")
    expect(calls).toEqual([undefined])
    expect(launcher.keepCompiledCode({ env: {}, enable, ownDirectory: () => "/private/cache" })).toBe("/private/cache")
    expect(calls).toEqual([undefined, "/private/cache"])
    expect(launcher.keepCompiledCode({ env: {}, enable: null })).toBeUndefined()
  })
})

describe("native standalone binary discovery, trust boundaries and fallback", () => {
  it("restricts native execution to proven commands and strict platform/libc/AVX2 candidates", async () => {
    const launcher = await loadLauncher()
    expect([...launcher.nativeProvenCommands]).toEqual(["inventory"])
    expect(launcher.isNativeEligibleCommand(["inventory"])).toBe(true)
    expect(launcher.isNativeEligibleCommand(["inventory", "--json"])).toBe(true)
    expect(launcher.isNativeEligibleCommand(["inventory", "--help"])).toBe(true)
    for (
      const args of [
        [],
        ["--help"],
        ["apply"],
        ["replay"],
        ["check"],
        ["predict"],
        ["bench"],
        ["status", "abc"],
        ["worktree", "list"],
        ["sandbox", "list"],
        ["mcp"],
        ["compare"]
      ]
    ) {
      expect(launcher.isNativeEligibleCommand(args), args.join(" ")).toBe(false)
    }

    expect(launcher.detectLinuxLibc({ readFile: () => "7f00 r-xp /lib/ld-musl-x86_64.so.1\n" })).toBe("musl")
    expect(launcher.detectLinuxLibc({ readFile: () => "7f00 r-xp /lib/x86_64-linux-gnu/libc.so.6\n" })).toBe("glibc")
    expect(
      launcher.detectLinuxLibc({
        readFile: () => {
          throw new Error("no proc")
        },
        exists: (path) => path === "/etc/alpine-release"
      })
    ).toBe("musl")
    const empty = () => ""
    const absent = () => false
    expect(launcher.detectLinuxLibc({ readFile: empty, exists: absent, glibcVersion: () => "2.39" })).toBe("glibc")
    expect(launcher.detectLinuxLibc({ readFile: empty, exists: absent, glibcVersion: () => undefined }))
      .toBeUndefined()

    expect(launcher.nativeBinaryPackages({ platform: "darwin", arch: "arm64" })).toEqual(["@smthrs/ci-darwin-arm64"])
    expect(launcher.nativeBinaryPackages({ platform: "darwin", arch: "x64", hasAvx2: true })).toEqual([
      "@smthrs/ci-darwin-x64",
      "@smthrs/ci-darwin-x64-baseline"
    ])
    expect(launcher.nativeBinaryPackages({ platform: "darwin", arch: "x64", hasAvx2: false })).toEqual([
      "@smthrs/ci-darwin-x64-baseline"
    ])
    expect(launcher.nativeBinaryPackages({ platform: "linux", arch: "arm64", libc: "glibc" })).toEqual([
      "@smthrs/ci-linux-arm64"
    ])
    expect(launcher.nativeBinaryPackages({ platform: "linux", arch: "arm64", libc: "musl" })).toEqual([
      "@smthrs/ci-linux-arm64-musl"
    ])
    expect(launcher.nativeBinaryPackages({ platform: "linux", arch: "x64", libc: "glibc", hasAvx2: true })).toEqual([
      "@smthrs/ci-linux-x64",
      "@smthrs/ci-linux-x64-baseline"
    ])
    expect(launcher.nativeBinaryPackages({ platform: "linux", arch: "x64", libc: "glibc", hasAvx2: false })).toEqual([
      "@smthrs/ci-linux-x64-baseline"
    ])
    expect(launcher.nativeBinaryPackages({ platform: "linux", arch: "x64", libc: "musl", hasAvx2: true })).toEqual([
      "@smthrs/ci-linux-x64-musl",
      "@smthrs/ci-linux-x64-baseline-musl"
    ])
    expect(launcher.nativeBinaryPackages({ platform: "linux", arch: "x64", libc: "musl", hasAvx2: false })).toEqual([
      "@smthrs/ci-linux-x64-baseline-musl"
    ])
    expect(launcher.nativeBinaryPackages({ platform: "linux", arch: "x64", libc: null })).toEqual([])
    expect(launcher.nativeBinaryPackages({ platform: "win32", arch: "x64" })).toEqual([])
    expect(launcher.nativeBinaryPackages({ platform: "linux", arch: "ia32", libc: "glibc" })).toEqual([])
  })

  it("enforces checkout, version, symlink, and permission trust checks on native binaries", async () => {
    const launcher = await loadLauncher()
    const repo = makeGitFixture()
    const install = tempDir("smithers-ci-native-trust-")
    const ownDir = join(install, "node_modules", "smithers-ci")
    const ownManifest = join(ownDir, "package.json")
    const pkgDir = join(install, "node_modules", "@smthrs", "ci-darwin-arm64")
    const pkgManifest = join(pkgDir, "package.json")
    const pkgBin = join(pkgDir, "bin", "smithers-ci")
    mkdirSync(ownDir, { recursive: true })
    mkdirSync(dirname(pkgBin), { recursive: true })
    writeFileSync(ownManifest, "{\"name\":\"smithers-ci\",\"version\":\"1.0.0-test\"}\n")
    writeFileSync(pkgManifest, "{\"name\":\"@smthrs/ci-darwin-arm64\",\"version\":\"1.0.0-test\"}\n")
    writeFileSync(pkgBin, "#!/bin/sh\necho native\n", { mode: 0o755 })

    const resolvePackage = (specifier: string) => {
      if (specifier === "@smthrs/ci-darwin-arm64/package.json") return pkgManifest
      throw new Error("MODULE_NOT_FOUND")
    }
    const baseOpts = {
      args: ["inventory", "--json"],
      checkout: false,
      cwd: repo,
      env: {},
      platform: "darwin",
      arch: "arm64",
      ownManifestPath: ownManifest,
      resolvePackage
    }

    // Valid installed platform package resolves cleanly.
    expect(launcher.resolveNativeBinary(baseOpts)).toBe(realpathSync(pkgBin))

    // Checkout, unproven command, opt-out env vars, and post-restart state all skip native.
    expect(launcher.resolveNativeBinary({ ...baseOpts, checkout: true })).toBeUndefined()
    expect(launcher.resolveNativeBinary({ ...baseOpts, args: ["replay"] })).toBeUndefined()
    expect(launcher.resolveNativeBinary({ ...baseOpts, env: { SMITHERS_CI_NATIVE: "0" } })).toBeUndefined()
    expect(launcher.resolveNativeBinary({ ...baseOpts, env: { SMITHERS_CI_DISABLE_NATIVE: "1" } })).toBeUndefined()
    expect(launcher.resolveNativeBinary({ ...baseOpts, env: { SMITHERS_CI_ENVIRONMENT: "/tmp/p" } })).toBeUndefined()

    // Version mismatch is refused.
    writeFileSync(pkgManifest, "{\"name\":\"@smthrs/ci-darwin-arm64\",\"version\":\"1.0.0-other\"}\n")
    expect(launcher.resolveNativeBinary(baseOpts)).toBeUndefined()
    writeFileSync(pkgManifest, "{\"name\":\"@smthrs/ci-darwin-arm64\",\"version\":\"1.0.0-test\"}\n")

    // World-writable package binary is refused.
    chmodSync(pkgBin, 0o777)
    expect(launcher.resolveNativeBinary(baseOpts)).toBeUndefined()
    chmodSync(pkgBin, 0o755)

    // Symlink escaping the platform package directory is refused.
    const outsideBin = join(install, "escaped-bin")
    writeFileSync(outsideBin, "#!/bin/sh\necho escaped\n", { mode: 0o755 })
    rmSync(pkgBin)
    symlinkSync(outsideBin, pkgBin)
    expect(launcher.resolveNativeBinary(baseOpts)).toBeUndefined()

    // Explicit override accepts trusted outside binaries and refuses relative, in-repo, world-writable, or non-exec.
    expect(launcher.resolveNativeBinary({ ...baseOpts, env: { SMITHERS_CI_NATIVE_BIN: outsideBin } })).toBe(
      realpathSync(outsideBin)
    )
    expect(launcher.resolveNativeBinary({ ...baseOpts, env: { SMITHERS_CI_NATIVE_BIN: "./relative" } })).toBeUndefined()

    const repoBin = join(repo, "evil-bin")
    writeFileSync(repoBin, "#!/bin/sh\necho evil\n", { mode: 0o755 })
    expect(launcher.resolveNativeBinary({ ...baseOpts, env: { SMITHERS_CI_NATIVE_BIN: repoBin } })).toBeUndefined()
    const linkToRepo = join(install, "link-to-repo-bin")
    symlinkSync(repoBin, linkToRepo)
    expect(launcher.resolveNativeBinary({ ...baseOpts, env: { SMITHERS_CI_NATIVE_BIN: linkToRepo } })).toBeUndefined()

    const nonExec = join(install, "non-exec")
    writeFileSync(nonExec, "#!/bin/sh\n", { mode: 0o644 })
    expect(launcher.resolveNativeBinary({ ...baseOpts, env: { SMITHERS_CI_NATIVE_BIN: nonExec } })).toBeUndefined()

    chmodSync(outsideBin, 0o757)
    expect(launcher.resolveNativeBinary({ ...baseOpts, env: { SMITHERS_CI_NATIVE_BIN: outsideBin } })).toBeUndefined()
    expect(lstatSync(outsideBin).isFile()).toBe(true)
  })

  it("hands off via execve or spawn and falls back cleanly on ENOEXEC", async () => {
    const launcher = await loadLauncher()
    const seen: Array<{
      readonly file: string
      readonly argv: ReadonlyArray<string>
      readonly env: Record<string, string>
    }> = []
    const ok = await launcher.execNativeBinary(
      "/opt/native-ci",
      ["inventory", "--json"],
      { PATH: "/usr/bin", DROP: undefined },
      {
        execve: (file, argv, env) => {
          seen.push({ file, argv, env })
        }
      }
    )
    expect(ok).toBe(0)
    expect(seen).toEqual([
      { file: "/opt/native-ci", argv: ["/opt/native-ci", "inventory", "--json"], env: { PATH: "/usr/bin" } }
    ])

    // Failing execve returns undefined to trigger Node fallback.
    const fallbackExecve = await launcher.execNativeBinary("/opt/corrupt", ["inventory"], {}, {
      execve: () => {
        throw Object.assign(new Error("ENOEXEC"), { code: "ENOEXEC" })
      }
    })
    expect(fallbackExecve).toBeUndefined()

    // Spawn fallback path works on valid executables and returns undefined on corrupt binaries.
    const dir = tempDir("smithers-ci-exec-spawn-")
    const goodBin = join(dir, "good-bin")
    writeFileSync(goodBin, "#!/bin/sh\nexit 11\n", { mode: 0o755 })
    const goodCode = await launcher.execNativeBinary(goodBin, ["inventory"], { PATH: "/usr/bin:/bin" }, {
      execve: null
    })
    expect(goodCode).toBe(11)
    const badBin = join(dir, "bad-bin")
    writeFileSync(badBin, "#!/nonexistent/missing-loader\n", { mode: 0o755 })
    const badCode = await launcher.execNativeBinary(badBin, ["inventory"], { PATH: "/usr/bin:/bin" }, {
      execve: null
    })
    expect(badCode).toBeUndefined()
  })
})

it("scopes checkout compilation to the CLI project and restores discovery before running the command", () => {
  const root = realpathSync(tempDir("smithers-ci-startup-"))
  const receipt = join(root, "observed.json")
  const observe = "data:text/javascript," + encodeURIComponent(`
import { registerHooks } from "node:module"
import { writeFileSync } from "node:fs"
const projects = []
registerHooks({ resolve(specifier, context, next) {
  if (specifier === "vibelang/register") projects.push(process.env.VIBELANG_PROJECT)
  return next(specifier, context)
} })
process.on("exit", () => writeFileSync(${JSON.stringify(receipt)}, JSON.stringify({
  projects, after: process.env.VIBELANG_PROJECT
})))
`)
  const result = spawnSync(process.execPath, ["--import", observe, launcherPath, "check", "--help"], {
    cwd: root,
    env: {
      HOME: root,
      PATH: process.env.PATH,
      TMPDIR: tmpdir(),
      VIBELANG_CACHE_DIR: process.env.VIBELANG_CACHE_DIR,
      NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE
    },
    encoding: "utf8",
    timeout: 60_000
  })
  expect(result.status, result.stderr).toBe(0)
  expect(result.stdout).toContain("smithers-ci check")
  expect(JSON.parse(readFileSync(receipt, "utf8"))).toEqual({
    projects: [realpathSync(join(packageRoot, "tsconfig.json"))]
  })
})

describe("installed launcher subprocess behavior and parity", () => {
  it("prints the installed package version outside a repository without loading the bundle", () => {
    const cwd = tempDir("smithers-ci-version-")
    const synth = stageSyntheticInstall({ version: "1.0.0-test", withBundle: false })
    for (const flag of ["--version", "-v"]) {
      const result = spawnSync(process.execPath, [synth.bin, flag], { cwd, encoding: "utf8" })
      expect(result.status, result.stderr).toBe(0)
      expect(result.stdout).toBe("1.0.0-test\n")
    }
    const missing = spawnSync(process.execPath, [stageSyntheticInstall().bin, "--version"], { cwd, encoding: "utf8" })
    expect(missing.status).toBe(4)
    expect(missing.stderr).toContain("missing smithers-ci package version")
  })

  it("runs bundle with compile cache, keeps restart/help/saved/bench, and falls back safely", () => {
    const repo = makeGitFixture()
    const cacheDir = tempDir("smithers-ci-node-cc-")
    const synth = stageSyntheticInstall({ version: "1.0.0-test" })
    const baseEnv = {
      PATH: process.env["PATH"] ?? "/usr/bin:/bin",
      HOME: repo,
      TMPDIR: tmpdir(),
      NODE_COMPILE_CACHE: cacheDir
    }

    // Installed CLI prefers dist/bundle/cli.js.
    const bundled = spawnSync(process.execPath, [synth.bin, "inventory", "--json"], {
      cwd: repo,
      encoding: "utf8",
      env: baseEnv
    })
    expect(bundled.status, bundled.stderr).toBe(0)
    expect(bundled.stderr).toBe("")
    expect(JSON.parse(bundled.stdout)).toEqual({
      mode: "bundle",
      args: ["inventory", "--json"],
      cwd: realpathSync(repo),
      secret: null,
      inProcEnv: null
    })

    // Withheld env triggers Restart.js BEFORE loading the bundle and reaches the bundle in memory only.
    const restarted = spawnSync(process.execPath, [synth.bin, "inventory", "--json"], {
      cwd: repo,
      encoding: "utf8",
      env: { ...baseEnv, TEST_SECRET: "vault-token" }
    })
    expect(restarted.status, restarted.stderr).toBe(0)
    expect(restarted.stderr).toBe("")
    expect(JSON.parse(restarted.stdout)).toMatchObject({
      mode: "bundle",
      args: ["inventory", "--json"],
      secret: "vault-token",
      inProcEnv: null
    })

    // SMITHERS_CI_DISABLE_BUNDLE=1 falls back to dist/esm even across a restart handoff.
    const disabled = spawnSync(process.execPath, [synth.bin, "inventory", "--json"], {
      cwd: repo,
      encoding: "utf8",
      env: { ...baseEnv, TEST_SECRET: "vault-token", SMITHERS_CI_DISABLE_BUNDLE: "1" }
    })
    expect(disabled.status, disabled.stderr).toBe(0)
    expect(disabled.stderr).toBe("")
    expect(JSON.parse(disabled.stdout)).toMatchObject({
      mode: "esm",
      args: ["inventory", "--json"],
      secret: "vault-token",
      inProcEnv: null
    })

    // Top-level --help keeps Local tools footer; bench rewrites to replay --commits 1; status routes to Saved.js.
    const help = spawnSync(process.execPath, [synth.bin, "--help"], { cwd: repo, encoding: "utf8", env: baseEnv })
    expect(help.status, help.stderr).toBe(0)
    expect(help.stdout).toContain("bundled help")
    expect(help.stdout).toContain("Local tools")

    const bench = spawnSync(process.execPath, [synth.bin, "bench"], { cwd: repo, encoding: "utf8", env: baseEnv })
    expect(bench.status, bench.stderr).toBe(0)
    expect(JSON.parse(bench.stdout)).toMatchObject({ mode: "bundle", args: ["replay", "--commits", "1"] })
    for (const args of [["--commits", "3"], ["--commits=2"]]) {
      const explicit = spawnSync(process.execPath, [synth.bin, "bench", ...args], {
        cwd: repo,
        encoding: "utf8",
        env: baseEnv
      })
      expect(explicit.status, explicit.stderr).toBe(0)
      expect(JSON.parse(explicit.stdout).args).toEqual(["replay", ...args])
    }

    const saved = spawnSync(process.execPath, [synth.bin, "status", "abc"], {
      cwd: repo,
      encoding: "utf8",
      env: baseEnv
    })
    expect(saved.status, saved.stderr).toBe(0)
    expect(JSON.parse(saved.stdout)).toMatchObject({ mode: "saved", args: ["status", "abc"] })

    // Missing split chunk inside dist/bundle/ falls back cleanly to dist/esm.
    const brokenChunk = stageSyntheticInstall({
      version: "1.0.0-test",
      bundleSource: "import './chunk-missing-0000.js'\n"
    })
    const recovered = spawnSync(process.execPath, [brokenChunk.bin, "inventory"], {
      cwd: repo,
      encoding: "utf8",
      env: baseEnv
    })
    expect(recovered.status, recovered.stderr).toBe(0)
    expect(recovered.stderr).toBe("")
    expect(JSON.parse(recovered.stdout)).toMatchObject({ mode: "esm", args: ["inventory"] })
    const lateFailure = stageSyntheticInstall({
      bundleSource: "export async function runBundled() { console.log('started'); await import('./missing-late.js') }"
    })
    const once = spawnSync(process.execPath, [lateFailure.bin, "inventory"], {
      cwd: repo,
      encoding: "utf8",
      env: baseEnv
    })
    expect(once.status).toBe(4)
    expect(once.stdout).toBe("started\n")
    expect(once.stderr).toContain("missing-late.js")
  })

  it("hands off proven inventory commands to a trusted native binary and falls back safely", () => {
    const repo = makeGitFixture()
    const synth = stageSyntheticInstall({ version: "1.0.0-test" })
    const nativeDir = tempDir("smithers-ci-native-bin-")
    const goodNative = join(nativeDir, "smithers-ci-native")
    writeFileSync(goodNative, "#!/bin/sh\nprintf '{\"mode\":\"native\",\"args\":[\"%s\",\"%s\"]}\\n' \"$1\" \"$2\"\n", {
      mode: 0o755
    })
    const corruptNative = join(nativeDir, "smithers-ci-corrupt")
    writeFileSync(corruptNative, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x00]), { mode: 0o755 })

    const baseEnv = { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: repo, TMPDIR: tmpdir() }
    const checkoutEnv = process.env["VIBELANG_CACHE_DIR"] === undefined
      ? baseEnv
      : { ...baseEnv, VIBELANG_CACHE_DIR: process.env["VIBELANG_CACHE_DIR"] }

    // Proven command `inventory` uses verified native binary.
    const nativeRun = spawnSync(process.execPath, [synth.bin, "inventory", "--json"], {
      cwd: repo,
      encoding: "utf8",
      env: { ...baseEnv, SMITHERS_CI_NATIVE_BIN: goodNative }
    })
    expect(nativeRun.status, nativeRun.stderr).toBe(0)
    expect(nativeRun.stderr).toBe("")
    expect(JSON.parse(nativeRun.stdout)).toEqual({ mode: "native", args: ["inventory", "--json"] })

    // Unproven command `replay` stays on Node bundle even when SMITHERS_CI_NATIVE_BIN is configured.
    const unproven = spawnSync(process.execPath, [synth.bin, "replay"], {
      cwd: repo,
      encoding: "utf8",
      env: { ...baseEnv, SMITHERS_CI_NATIVE_BIN: goodNative }
    })
    expect(unproven.status, unproven.stderr).toBe(0)
    expect(JSON.parse(unproven.stdout)).toMatchObject({ mode: "bundle", args: ["replay"] })

    // Opt-out stays on Node bundle even after Restart.own strips SMITHERS_CI_NATIVE.
    const optedOut = spawnSync(process.execPath, [synth.bin, "inventory", "--json"], {
      cwd: repo,
      encoding: "utf8",
      env: { ...baseEnv, SMITHERS_CI_NATIVE_BIN: goodNative, SMITHERS_CI_NATIVE: "0" }
    })
    expect(optedOut.status, optedOut.stderr).toBe(0)
    expect(JSON.parse(optedOut.stdout)).toMatchObject({ mode: "bundle", args: ["inventory", "--json"] })

    // Corrupt native binary (kernel ENOEXEC) seamlessly falls back to Node bundle.
    const fallback = spawnSync(process.execPath, [synth.bin, "inventory", "--json"], {
      cwd: repo,
      encoding: "utf8",
      env: { ...baseEnv, SMITHERS_CI_NATIVE_BIN: corruptNative }
    })
    expect(fallback.status, fallback.stderr).toBe(0)
    // A failed execve lets Node flush its own experimental API warning.
    if (fallback.stderr !== "") expect(fallback.stderr).toContain("ExperimentalWarning: process.execve")
    expect(JSON.parse(fallback.stdout)).toMatchObject({ mode: "bundle", args: ["inventory", "--json"] })

    // Source checkout never delegates to native binaries even when SMITHERS_CI_NATIVE_BIN is set.
    const checkoutRun = spawnSync(process.execPath, [launcherPath, "inventory", "--json"], {
      cwd: repo,
      encoding: "utf8",
      env: { ...checkoutEnv, SMITHERS_CI_NATIVE_BIN: goodNative }
    })
    expect(checkoutRun.status, checkoutRun.stderr).toBe(0)
    expect(JSON.parse(checkoutRun.stdout)).not.toHaveProperty("mode", "native")
  })

  it("keeps the package chain for every inlined module location in compact CLI chunks", () => {
    const directory = join(packageRoot, "dist", "bundle")
    if (!existsSync(join(directory, "cli.js"))) return

    let origins = 0
    for (const file of readdirSync(directory)) {
      if (!file.endsWith(".js")) continue
      const text = readFileSync(join(directory, file), "utf8").replaceAll("\\\n", "")
      const table = /^const __smthrsChains = (.+);$/m.exec(text)
      expect(table, file).not.toBeNull()
      const chains = JSON.parse(table![1]!)
      for (const match of text.matchAll(/__smthrsOriginMeta\s*\(\s*"([^"]+)"/g)) {
        expect(Object.hasOwn(chains, match[1]!), file).toBe(true)
        origins++
      }
    }
    expect(origins).toBeGreaterThan(0)
  })

  it("matches checkout inventory --json byte-for-byte through the real built dist/bundle/cli.js", () => {
    const builtBundle = join(packageRoot, "dist", "bundle", "cli.js")
    const builtRestart = join(packageRoot, "dist", "esm", "cli", "Restart.js")
    if (!existsSync(builtBundle) || !existsSync(builtRestart)) return

    const repo = makeGitFixture()
    const stage = tempDir("smithers-ci-real-bundle-")
    const installed = join(stage, "node_modules", "smithers-ci")
    mkdirSync(join(installed, "bin"), { recursive: true })
    cpSync(launcherPath, join(installed, "bin", "smithers-ci.mjs"))
    cpSync(bundleOriginPath, join(installed, "bin", "bundle-origin.mjs"))
    cpSync(join(packageRoot, "package.json"), join(installed, "package.json"))
    symlinkSync(join(packageRoot, "dist"), join(installed, "dist"))
    if (existsSync(join(packageRoot, "node_modules"))) {
      symlinkSync(join(packageRoot, "node_modules"), join(installed, "node_modules"))
    }
    const stagedBin = join(installed, "bin", "smithers-ci.mjs")
    const cacheDir = tempDir("smithers-ci-real-cc-")
    const baseEnv = {
      PATH: process.env["PATH"] ?? "/usr/bin:/bin",
      HOME: repo,
      TMPDIR: tmpdir(),
      NODE_COMPILE_CACHE: cacheDir
    }
    const checkoutEnv = process.env["VIBELANG_CACHE_DIR"] === undefined
      ? baseEnv
      : { ...baseEnv, VIBELANG_CACHE_DIR: process.env["VIBELANG_CACHE_DIR"] }

    const expected = spawnSync(process.execPath, [launcherPath, "inventory", "--json"], {
      cwd: repo,
      encoding: "utf8",
      env: checkoutEnv
    })
    expect(expected.status, expected.stderr).toBe(0)
    expect(expected.stderr).toBe("")

    // Minimal env via real built dist/bundle/cli.js (cold + warm compile cache).
    for (const round of [1, 2]) {
      const bundled = spawnSync(process.execPath, [stagedBin, "inventory", "--json"], {
        cwd: repo,
        encoding: "utf8",
        env: baseEnv
      })
      expect(bundled.status, `round ${round}: ${bundled.stderr}`).toBe(0)
      expect(bundled.stderr, `round ${round}`).toBe("")
      expect(bundled.stdout, `round ${round}`).toBe(expected.stdout)
    }

    // Restart handoff with withheld secret through real built dist/bundle/cli.js.
    const restarted = spawnSync(process.execPath, [stagedBin, "inventory", "--json"], {
      cwd: repo,
      encoding: "utf8",
      env: { ...baseEnv, SMITHERS_CI_PARITY_SECRET: "trigger-real-restart" }
    })
    expect(restarted.status, restarted.stderr).toBe(0)
    expect(restarted.stderr).toBe("")
    expect(restarted.stdout).toBe(expected.stdout)
  })
})
