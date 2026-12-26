/**
 * Fast-path launcher routing, precompiled build-bundle fallback safety, environment restart handoff,
 * and real packaged-path execution for `dist/bundle-build/bin.js`.
 */
import { spawnSync } from "node:child_process"
import {
  closeSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from "node:fs"
import { stripTypeScriptTypes } from "node:module"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { describe, expect, it } from "vitest"
import { apartArguments, findProgram, pipeName, tokenName } from "../bin/apart.mjs"
import {
  buildOnlyVerbs,
  isBundleLoadFallbackError,
  isFastBuildCommand,
  selectRuntime,
  unifiedOnlyFlags,
  unifiedOnlyPrefixes
} from "../bin/launcher.mjs"
import { binDirectory, packageRoot, processBudget, temporaryDirectoryPrefix } from "./support/bin.ts"

const nodeCapabilities = {
  versions: { node: "22.22.0" },
  registerHooks: () => ({ deregister: () => {} })
}

const bunCapabilities = {
  versions: { node: "22.22.0", bun: "1.2.0" },
  registerHooks: () => ({ deregister: () => {} })
}

const installedDefaults = {
  checkout: false,
  nodeSupported: true,
  hasBuildBundle: true,
  hasFullBundle: true,
  hasBuiltEntry: true,
  hasBundleOrigin: true,
  ...nodeCapabilities,
  env: {}
}

describe("fast build command routing", () => {
  it("accepts build-only verbs and smithers-ci replay invocation shapes", () => {
    for (const verb of buildOnlyVerbs) {
      expect(isFastBuildCommand([verb, "//..."], nodeCapabilities)).toBe(true)
    }
    const replayPlan = [
      "ci",
      "//:check",
      "--plan",
      "--format",
      "json",
      "--workspace",
      "/tmp/ws",
      "--workspace-file",
      "/tmp/ws.smithers",
      "--cache-dir",
      "/tmp/cache"
    ]
    const replayRun = [
      "ci",
      "//:check",
      "--workspace",
      "/tmp/ws",
      "--workspace-file",
      "/tmp/ws.smithers",
      "--cache-dir",
      "/tmp/cache",
      "--results-file",
      "/tmp/rec.json",
      "--ui",
      "plain",
      "--jobs",
      "4"
    ]
    expect(isFastBuildCommand(replayPlan, nodeCapabilities)).toBe(true)
    expect(isFastBuildCommand(replayRun, nodeCapabilities)).toBe(true)
    expect(isFastBuildCommand(["ci", "//...", "--json", "--no-cache"], nodeCapabilities)).toBe(true)
    expect(isFastBuildCommand(["affected", "ci", "//...", "--base", "origin/main"], nodeCapabilities)).toBe(true)
  })

  it("routes explicit target writes through the build CLI and keeps unified invocation handling", () => {
    const args = ["target", "//:targetIndex", "--write"]
    expect(selectRuntime({ ...installedDefaults, checkout: true, args })).toBe("source-fast")
    expect(selectRuntime({ ...installedDefaults, args })).toBe("build-bundle")
    for (const extra of [["--root", "."], ["--help"], ["--mcp"], ["--json", "false"], ["--", "arg"]]) {
      expect(selectRuntime({ ...installedDefaults, args: [...args, ...extra] })).toBe("full-bundle")
    }
    expect(isFastBuildCommand(["target"], nodeCapabilities)).toBe(false)
  })

  it("rejects non-build commands, leading flags, unified-only flags, and ambiguous boolean literals", () => {
    expect(isFastBuildCommand([], nodeCapabilities)).toBe(false)
    expect(isFastBuildCommand(["ci"], nodeCapabilities)).toBe(false)
    expect(isFastBuildCommand(["--version"], nodeCapabilities)).toBe(false)
    expect(isFastBuildCommand(["--help"], nodeCapabilities)).toBe(false)
    expect(isFastBuildCommand(["flow", "list"], nodeCapabilities)).toBe(false)
    expect(isFastBuildCommand(["runs", "list"], nodeCapabilities)).toBe(false)
    expect(isFastBuildCommand(["--json", "ci", "//..."], nodeCapabilities)).toBe(false)

    for (const flag of unifiedOnlyFlags) {
      expect(isFastBuildCommand(["ci", "//...", flag], nodeCapabilities)).toBe(false)
    }
    for (const prefix of unifiedOnlyPrefixes) {
      expect(isFastBuildCommand(["ci", "//...", `${prefix}value`], nodeCapabilities)).toBe(false)
    }
    expect(isFastBuildCommand(["ci", "//...", "--json", "true"], nodeCapabilities)).toBe(false)
    expect(isFastBuildCommand(["ci", "//...", "--verbose", "0"], nodeCapabilities)).toBe(false)
    expect(isFastBuildCommand(["ci", "//...", "--silent", "no"], nodeCapabilities)).toBe(false)
  })

  it("rejects Bun and runtimes without Module.registerHooks", () => {
    expect(isFastBuildCommand(["ci", "//..."], bunCapabilities)).toBe(false)
    expect(isFastBuildCommand(["ci", "//..."], { versions: { node: "22.22.0" }, registerHooks: null })).toBe(false)
  })
})

describe("runtime mode selection and load fallback guards", () => {
  it("selects the expected runtime across installed, opt-out, fallback, old Node, and checkout states", () => {
    expect(selectRuntime({ ...installedDefaults, args: ["ci", "//..."] })).toBe("build-bundle")
    expect(selectRuntime({ ...installedDefaults, args: ["--help"] })).toBe("full-bundle")
    expect(selectRuntime({ ...installedDefaults, args: ["flow", "list"] })).toBe("full-bundle")
    expect(selectRuntime({ ...installedDefaults, args: ["ci", "--help"] })).toBe("full-bundle")
    expect(selectRuntime({ ...installedDefaults, args: ["ci", "//...", "--root", "/x"] })).toBe("full-bundle")
    expect(selectRuntime({ ...installedDefaults, args: ["--version"] })).toBe("version")
    expect(selectRuntime({ ...installedDefaults, args: ["--version", "--json"] })).toBe("full-bundle")

    // Opt-outs degrade cleanly without hiding bare --version shortcut.
    expect(selectRuntime({
      ...installedDefaults,
      args: ["ci", "//..."],
      env: { SMITHERS_DISABLE_BUILD_BUNDLE: "1" }
    })).toBe("full-bundle")
    expect(selectRuntime({
      ...installedDefaults,
      args: ["--version"],
      env: { SMITHERS_DISABLE_BUILD_BUNDLE: "1" }
    })).toBe("version")
    expect(selectRuntime({
      ...installedDefaults,
      args: ["ci", "//..."],
      env: { SMITHERS_DISABLE_BUNDLE: "1" }
    })).toBe("built-fast")
    expect(selectRuntime({
      ...installedDefaults,
      args: ["--help"],
      env: { SMITHERS_DISABLE_BUNDLE: "1" }
    })).toBe("built")

    // Missing fast bundle, missing origin helper, unsupported Node, Bun, checkout, and unbuilt trees.
    expect(selectRuntime({ ...installedDefaults, hasBuildBundle: false, args: ["ci", "//..."] })).toBe("full-bundle")
    expect(selectRuntime({ ...installedDefaults, hasBundleOrigin: false, args: ["ci", "//..."] })).toBe("built-fast")
    expect(selectRuntime({ ...installedDefaults, hasBundleOrigin: false, args: ["--help"] })).toBe("built")
    expect(selectRuntime({ ...installedDefaults, nodeSupported: false, args: ["ci", "//..."] })).toBe("built")
    expect(selectRuntime({ ...installedDefaults, ...bunCapabilities, args: ["ci", "//..."] })).toBe("built")
    expect(selectRuntime({ ...installedDefaults, checkout: true, args: ["ci", "//..."] })).toBe("source-fast")
    expect(selectRuntime({ ...installedDefaults, checkout: true, args: ["flow", "list"] })).toBe("source")
    expect(selectRuntime({
      ...installedDefaults,
      hasBuildBundle: false,
      hasFullBundle: false,
      hasBuiltEntry: false,
      args: ["ci", "//..."]
    })).toBe("source-fast")
  })

  it("limits bundle load fallback strictly to syntax errors and missing files inside the bundle directory", () => {
    const bundleUrl = "file:///opt/cli/dist/bundle-build/bin.js"
    const missingChunk = Object.assign(new Error("missing"), {
      code: "ERR_MODULE_NOT_FOUND",
      url: "file:///opt/cli/dist/bundle-build/chunk.js"
    })
    const missingExternal = Object.assign(new Error("missing dep"), {
      code: "ERR_MODULE_NOT_FOUND",
      url: "file:///opt/cli/node_modules/tsx/index.js"
    })
    const missingBundleFile = Object.assign(new Error("missing file"), {
      code: "ENOENT",
      path: "/opt/cli/dist/bundle-build/bin.js"
    })
    const missingOtherFile = Object.assign(new Error("missing other"), {
      code: "ENOENT",
      path: "/opt/cli/node_modules/tsx/package.json"
    })
    expect(isBundleLoadFallbackError(new SyntaxError("unexpected token"), bundleUrl)).toBe(true)
    expect(isBundleLoadFallbackError(missingChunk, bundleUrl)).toBe(true)
    expect(isBundleLoadFallbackError(missingExternal, bundleUrl)).toBe(false)
    expect(isBundleLoadFallbackError(missingBundleFile, bundleUrl)).toBe(true)
    expect(isBundleLoadFallbackError(missingOtherFile, bundleUrl)).toBe(false)
    expect(isBundleLoadFallbackError(new Error("runtime failure"), bundleUrl)).toBe(false)
  })
})

interface StagedOptions {
  readonly minimum?: string | undefined
  readonly buildBundleSource?: string | null | undefined
  readonly fullBundleSource?: string | undefined
  readonly esmBinSource?: string | undefined
}

const entryOf = (stdout: string): string => (JSON.parse(stdout) as { readonly entry: string }).entry

const writeProxyWrapper = (wrapperPath: string, targetPath: string, tokenValue: string): void => {
  writeFileSync(
    wrapperPath,
    [
      "import { pathToFileURL } from \"node:url\"",
      `let token = ${JSON.stringify(tokenValue)}`,
      "process.env = new Proxy(process.env, {",
      "  get: (target, key) =>",
      "    key === \"SMITHERS_CACHE_TOKEN\" && token !== \"\" ? token : Reflect.get(target, key),",
      "  has: (target, key) =>",
      "    (key === \"SMITHERS_CACHE_TOKEN\" && token !== \"\") || Reflect.has(target, key),",
      "  set: (target, key, value) => Reflect.set(target, key, value),",
      "  deleteProperty: (target, key) => {",
      "    if (key === \"SMITHERS_CACHE_TOKEN\") token = \"\"",
      "    return Reflect.deleteProperty(target, key)",
      "  }",
      "})",
      `const target = ${JSON.stringify(targetPath)}`,
      "process.argv = [process.execPath, target, ...process.argv.slice(2)]",
      "await import(pathToFileURL(target).href)"
    ].join("\n") + "\n"
  )
}

const defaultBuildBundleSource = [
  "import { getCompileCacheDir } from \"node:module\"",
  "import inner from \"smthrs-from:outer!inner\"",
  "export const runBuild = async ({ args, approvalsUrl }) => {",
  "  process.stdout.write(JSON.stringify({",
  "    entry: \"build-bundle\",",
  "    args,",
  "    approvalsUrl,",
  "    inner,",
  "    compileCache: getCompileCacheDir() !== undefined,",
  "    cacheToken: process.env[\"SMITHERS_CACHE_TOKEN\"] ?? null,",
  "    cacheTokenEnumerable: Object.keys(process.env).includes(\"SMITHERS_CACHE_TOKEN\"),",
  "    cacheUrl: process.env[\"SMITHERS_CACHE_URL\"] ?? null,",
  "    customFlag: process.env[\"CUSTOM_FLAG\"] ?? null",
  "  }) + \"\\n\")",
  "}"
].join("\n") + "\n"

const defaultFullBundleSource = [
  "import { getCompileCacheDir } from \"node:module\"",
  "import inner from \"smthrs-from:outer!inner\"",
  "process.stdout.write(JSON.stringify({",
  "  entry: \"full-bundle\",",
  "  args: process.argv.slice(2),",
  "  inner,",
  "  compileCache: getCompileCacheDir() !== undefined",
  "}) + \"\\n\")"
].join("\n") + "\n"

const stagePackaged = (root: string, options: StagedOptions = {}): void => {
  cpSync(binDirectory, join(root, "bin"), { recursive: true })
  mkdirSync(join(root, "dist", "esm", "internal"), { recursive: true })
  mkdirSync(join(root, "dist", "bundle"), { recursive: true })
  const nodeVersion = stripTypeScriptTypes(
    readFileSync(join(packageRoot, "src", "internal", "NodeVersion.ts"), "utf8")
  )
  writeFileSync(
    join(root, "dist", "esm", "internal", "NodeVersion.js"),
    options.minimum === undefined
      ? nodeVersion
      : nodeVersion.replace(/minimum = "[^"]+"/, `minimum = "${options.minimum}"`)
  )
  writeFileSync(
    join(root, "dist", "esm", "bin.js"),
    options.esmBinSource ?? "process.stdout.write(\"separate-esm\\n\")\n"
  )
  writeFileSync(join(root, "dist", "esm", "Version.js"), "export const packageVersion = \"9.8.7-staged\"\n")
  writeFileSync(join(root, "dist", "bundle", "bin.js"), options.fullBundleSource ?? defaultFullBundleSource)
  if (options.buildBundleSource !== null) {
    mkdirSync(join(root, "dist", "bundle-build"), { recursive: true })
    writeFileSync(
      join(root, "dist", "bundle-build", "bin.js"),
      options.buildBundleSource ?? defaultBuildBundleSource
    )
  }
  const inner = join(root, "node_modules", "outer", "node_modules", "inner")
  mkdirSync(inner, { recursive: true })
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "@smthrs/cli", type: "module" }))
  writeFileSync(join(root, "node_modules", "outer", "package.json"), JSON.stringify({ name: "outer" }))
  writeFileSync(
    join(inner, "package.json"),
    JSON.stringify({ name: "inner", type: "module", exports: "./index.js" })
  )
  writeFileSync(join(inner, "index.js"), "export default \"the importer's own inner\"\n")
}

const runStaged = (
  root: string,
  args: ReadonlyArray<string>,
  extraEnv: Readonly<Record<string, string>> = {}
) => {
  mkdirSync(join(root, "tmp"), { recursive: true })
  return spawnSync(process.execPath, [join(root, "bin", "smithers.mjs"), ...args], {
    cwd: root,
    encoding: "utf8",
    timeout: 180_000,
    env: {
      PATH: process.env["PATH"] ?? "",
      HOME: root,
      TMPDIR: join(root, "tmp"),
      NODE_COMPILE_CACHE: join(root, "compile-cache"),
      ...extraEnv
    }
  })
}

const searchPath = process.env["PATH"] ?? ""
const bwrap = findProgram("bwrap", searchPath)
const holdsBwrap = process.platform === "linux" &&
  bwrap !== undefined &&
  spawnSync(bwrap, [...apartArguments(process.getuid?.() ?? 0), "true"], { stdio: "ignore" }).status === 0

describe("staged packaged launcher fast path and fallbacks", processBudget, () => {
  it("routes eligible build and replay commands to dist/bundle-build/bin.js with hooks and compile cache", () => {
    const root = realpathSync(mkdtempSync(temporaryDirectoryPrefix))
    try {
      stagePackaged(root)
      const replayArgs = [
        "ci",
        "//:check",
        "--workspace",
        "/tmp/ws",
        "--workspace-file",
        "/tmp/ws.smithers",
        "--cache-dir",
        "/tmp/cache",
        "--results-file",
        "/tmp/rec.json",
        "--ui",
        "plain",
        "--jobs",
        "2"
      ]
      const result = runStaged(root, replayArgs)
      expect(result.error).toBeUndefined()
      expect(result.status, result.stderr).toBe(0)
      const parsed = JSON.parse(result.stdout) as {
        readonly entry: string
        readonly args: ReadonlyArray<string>
        readonly approvalsUrl: string
        readonly inner: string
        readonly compileCache: boolean
      }
      expect(parsed.entry).toBe("build-bundle")
      expect(parsed.args).toEqual(replayArgs)
      expect(parsed.approvalsUrl).toBe(pathToFileURL(join(root, "dist", "esm", "cli", "TargetApprovals.js")).href)
      expect(parsed.inner).toBe("the importer's own inner")
      expect(parsed.compileCache).toBe(true)
      expect(readdirSync(join(root, "compile-cache")).length).toBeGreaterThan(0)

      const targetArgs = ["target", "//:targetIndex", "--write"]
      const target = runStaged(root, targetArgs)
      expect(target.status, target.stderr).toBe(0)
      expect(JSON.parse(target.stdout)).toMatchObject({
        entry: "build-bundle",
        args: targetArgs,
        approvalsUrl: parsed.approvalsUrl
      })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("routes non-fast commands to dist/bundle/bin.js and bare --version to Version.js without bundles", () => {
    const root = realpathSync(mkdtempSync(temporaryDirectoryPrefix))
    try {
      stagePackaged(root)
      for (const args of [["--help"], ["ci", "--help"], ["ci", "//...", "--root", "/x"], ["flow", "list"]]) {
        const result = runStaged(root, args)
        expect(result.status, result.stderr).toBe(0)
        const parsed = JSON.parse(result.stdout) as { readonly entry: string; readonly args: ReadonlyArray<string> }
        expect(parsed.entry).toBe("full-bundle")
        expect(parsed.args).toEqual(args)
      }
      const version = runStaged(root, ["--version"], {
        NODE_COMPILE_CACHE: join(root, "version-cache"),
        NODE_DISABLE_COMPILE_CACHE: "1"
      })
      expect(version.status, version.stderr).toBe(0)
      expect(version.stdout).toBe("9.8.7-staged\n")
      expect(existsSync(join(root, "version-cache"))).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("honors SMITHERS_DISABLE_BUILD_BUNDLE=1 and SMITHERS_DISABLE_BUNDLE=1 opt-outs", () => {
    const root = realpathSync(mkdtempSync(temporaryDirectoryPrefix))
    try {
      stagePackaged(root)
      const disabledFast = runStaged(root, ["ci", "//..."], { SMITHERS_DISABLE_BUILD_BUNDLE: "1" })
      expect(disabledFast.status, disabledFast.stderr).toBe(0)
      expect(entryOf(disabledFast.stdout)).toBe("full-bundle")

      const disabledAll = runStaged(root, ["--help"], { SMITHERS_DISABLE_BUNDLE: "1" })
      expect(disabledAll.status, disabledAll.stderr).toBe(0)
      expect(disabledAll.stdout).toBe("separate-esm\n")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("falls back cleanly to dist/bundle/bin.js when the fast bundle is missing, corrupt, or incomplete", () => {
    const missingSibling = "import \"./missing-chunk.js\"\nexport const runBuild = async () => {}\n"
    const cases: ReadonlyArray<{ readonly name: string; readonly source: string | null }> = [
      { name: "absent", source: null },
      { name: "syntax error", source: "export const runBuild = (\n" },
      { name: "missing runBuild export", source: "export const other = 1\n" },
      { name: "missing sibling chunk", source: missingSibling }
    ]
    for (const item of cases) {
      const root = realpathSync(mkdtempSync(temporaryDirectoryPrefix))
      try {
        stagePackaged(root, { buildBundleSource: item.source })
        const result = runStaged(root, ["ci", "//..."])
        expect(result.status, `${item.name}: ${result.stderr}`).toBe(0)
        const parsed = JSON.parse(result.stdout) as { readonly entry: string; readonly inner: string }
        expect(parsed.entry, item.name).toBe("full-bundle")
        expect(parsed.inner, item.name).toBe("the importer's own inner")
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    }
  })

  it("surfaces missing external dependencies and never replays a fast-bundle failure in the full bundle", () => {
    const brokenDepRoot = realpathSync(mkdtempSync(temporaryDirectoryPrefix))
    try {
      stagePackaged(brokenDepRoot, {
        buildBundleSource: "import \"smthrs-from:outer!absent-dep\"\nexport const runBuild = async () => {}\n"
      })
      const result = runStaged(brokenDepRoot, ["ci", "//..."])
      expect(result.status).not.toBe(0)
      expect(result.stdout).not.toContain("full-bundle")
    } finally {
      rmSync(brokenDepRoot, { recursive: true, force: true })
    }

    const postStartRoot = realpathSync(mkdtempSync(temporaryDirectoryPrefix))
    try {
      const marker = join(postStartRoot, "started.txt")
      stagePackaged(postStartRoot, {
        buildBundleSource: [
          "import { writeFileSync } from \"node:fs\"",
          "export const runBuild = async () => {",
          `  writeFileSync(${JSON.stringify(marker)}, "ran-once")`,
          "  throw new Error(\"boom after start\")",
          "}"
        ].join("\n") + "\n"
      })
      const result = runStaged(postStartRoot, ["ci", "//..."])
      expect(result.status).not.toBe(0)
      expect(readFileSync(marker, "utf8")).toBe("ran-once")
      expect(result.stdout).not.toContain("full-bundle")
    } finally {
      rmSync(postStartRoot, { recursive: true, force: true })
    }
  })

  it("skips both bundles on an unsupported Node release and ignores stale dist inside a source checkout", () => {
    const oldNodeRoot = realpathSync(mkdtempSync(temporaryDirectoryPrefix))
    try {
      stagePackaged(oldNodeRoot, { minimum: "999.0.0" })
      const result = runStaged(oldNodeRoot, ["ci", "//..."])
      expect(result.status, result.stderr).toBe(0)
      expect(result.stdout).toBe("separate-esm\n")
    } finally {
      rmSync(oldNodeRoot, { recursive: true, force: true })
    }

    const checkoutRoot = realpathSync(mkdtempSync(temporaryDirectoryPrefix))
    try {
      writeFileSync(join(checkoutRoot, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n")
      const pkg = join(checkoutRoot, "packages", "smithers")
      mkdirSync(pkg, { recursive: true })
      stagePackaged(pkg)
      mkdirSync(join(pkg, "src"), { recursive: true })
      writeFileSync(join(pkg, "src", "bin.ts"), "process.stdout.write(\"source-entry\\n\")\n")
      const result = runStaged(pkg, ["--help"])
      expect(result.status, result.stderr).toBe(0)
      expect(result.stdout).toBe("source-entry\n")
    } finally {
      rmSync(checkoutRoot, { recursive: true, force: true })
    }
  })

  it("restores SMITHERS_START_PIPE variables and Proxy cache tokens before selecting the fast bundle", () => {
    const runWithPipe = (root: string, fileName: string, payload: Readonly<Record<string, string>>) => {
      const pipeFile = join(root, fileName)
      writeFileSync(pipeFile, JSON.stringify(payload))
      const fd = openSync(pipeFile, "r")
      try {
        return spawnSync(process.execPath, [join(root, "bin", "smithers.mjs"), "ci", "//..."], {
          cwd: root,
          encoding: "utf8",
          timeout: 180_000,
          stdio: ["ignore", "pipe", "pipe", fd],
          env: {
            PATH: searchPath,
            HOME: root,
            TMPDIR: join(root, "tmp"),
            NODE_COMPILE_CACHE: join(root, "compile-cache"),
            [pipeName]: "3"
          }
        })
      } finally {
        closeSync(fd)
      }
    }

    const root = realpathSync(mkdtempSync(temporaryDirectoryPrefix))
    try {
      stagePackaged(root)
      mkdirSync(join(root, "tmp"), { recursive: true })

      // 1. Direct SMITHERS_START_PIPE handoff (as apart.mjs starts the child inside bwrap).
      const pipedResult = runWithPipe(root, "pipe.json", {
        [tokenName]: "piped-secret-token",
        SMITHERS_CACHE_URL: "https://cache.example.invalid",
        CUSTOM_FLAG: "from-pipe"
      })
      expect(pipedResult.status, pipedResult.stderr).toBe(0)
      const pipedSeen = JSON.parse(pipedResult.stdout) as {
        readonly entry: string
        readonly cacheToken: string | null
        readonly cacheTokenEnumerable: boolean
        readonly cacheUrl: string | null
        readonly customFlag: string | null
      }
      expect(pipedSeen.entry).toBe("build-bundle")
      expect(pipedSeen.cacheToken).toBe("piped-secret-token")
      expect(pipedSeen.cacheTokenEnumerable).toBe(false)
      expect(pipedSeen.cacheUrl).toBe("https://cache.example.invalid")
      expect(pipedSeen.customFlag).toBe("from-pipe")

      // 2. Opt-out delivered through SMITHERS_START_PIPE is honored after receive().
      const optOutResult = runWithPipe(root, "pipe-opt-out.json", {
        [tokenName]: "piped-secret-token",
        SMITHERS_DISABLE_BUILD_BUNDLE: "1"
      })
      expect(optOutResult.status, optOutResult.stderr).toBe(0)
      expect(entryOf(optOutResult.stdout)).toBe("full-bundle")

      // 3. Proxy wrapper matching smthrs-with-token.mjs delivers token by name without double-restarting.
      const wrapper = join(root, "proxy-wrapper.mjs")
      writeProxyWrapper(wrapper, join(root, "bin", "smithers.mjs"), "proxy-secret-token")
      const proxyResult = spawnSync(process.execPath, [wrapper, "ci", "//..."], {
        cwd: root,
        encoding: "utf8",
        timeout: 180_000,
        env: {
          PATH: searchPath,
          HOME: root,
          TMPDIR: join(root, "tmp"),
          NODE_COMPILE_CACHE: join(root, "compile-cache")
        }
      })
      expect(proxyResult.status, proxyResult.stderr).toBe(0)
      const proxySeen = JSON.parse(proxyResult.stdout) as {
        readonly entry: string
        readonly cacheToken: string | null
        readonly cacheTokenEnumerable: boolean
      }
      expect(proxySeen.entry).toBe("build-bundle")
      expect(proxySeen.cacheToken).toBe("proxy-secret-token")
      expect(proxySeen.cacheTokenEnumerable).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it.skipIf(!holdsBwrap)("restarts under bubblewrap with token into dist/bundle-build/bin.js", () => {
    const root = realpathSync(mkdtempSync(temporaryDirectoryPrefix))
    try {
      stagePackaged(root)
      const result = runStaged(root, ["ci", "//..."], {
        [tokenName]: "bwrap-secret-token",
        SMITHERS_CACHE_URL: "https://cache.example.invalid",
        CUSTOM_FLAG: "survived-bwrap"
      })
      expect(result.status, result.stderr).toBe(0)
      const seen = JSON.parse(result.stdout) as {
        readonly entry: string
        readonly cacheToken: string | null
        readonly cacheTokenEnumerable: boolean
        readonly cacheUrl: string | null
        readonly customFlag: string | null
      }
      expect(seen.entry).toBe("build-bundle")
      expect(seen.cacheToken).toBe("bwrap-secret-token")
      expect(seen.cacheTokenEnumerable).toBe(false)
      expect(seen.cacheUrl).toBe("https://cache.example.invalid")
      expect(seen.customFlag).toBe("survived-bwrap")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

const moduleObserver = (loadedReceipt: string) =>
  "data:text/javascript," + encodeURIComponent([
    "import { registerHooks } from \"node:module\"",
    "import { writeFileSync } from \"node:fs\"",
    "const loaded = new Set()",
    "registerHooks({ load(url, context, next) { loaded.add(url); return next(url, context) } })",
    `process.on("exit", () => writeFileSync(${JSON.stringify(loadedReceipt)}, JSON.stringify([...loaded])))`
  ].join("\n"))

describe("offline source build", processBudget, () => {
  it("plans a shell test without initializing DNS", () => {
    const root = realpathSync(mkdtempSync(temporaryDirectoryPrefix))
    try {
      const modules = join(root, "node_modules", "@smthrs")
      mkdirSync(modules, { recursive: true })
      symlinkSync(join(packageRoot, "build", "targets"), join(modules, "targets"), "junction")
      const catalog = "import { Smithers as S } from \"@smthrs/targets\"\n"
      writeFileSync(
        join(root, "WORKSPACE.ts"),
        catalog +
          "export const Workspace = S.Workspace(\"offline\", { repository: \"git+https://example.invalid/project.git\", cache: S.Cache({ directory: \".flows\" }) })\n"
      )
      writeFileSync(
        join(root, "PACKAGE.ts"),
        catalog + "export const Package = S.Package({ targets: { unit: S.Shell.Test({ shell: \"exit 0\" }) } })\n"
      )
      const receipt = join(root, "loaded.json")
      const planned = spawnSync(process.execPath, [
        "--import",
        moduleObserver(receipt),
        join(binDirectory, "smithers.mjs"),
        "ci",
        "//:unit",
        "--plan",
        "--format",
        "json"
      ], { cwd: root, encoding: "utf8", timeout: 180_000, env: { PATH: searchPath, HOME: root, TMPDIR: root } })
      expect(planned.status, planned.stderr).toBe(0)
      expect(JSON.parse(planned.stdout).roots).toEqual(["//:unit"])
      const loaded = JSON.parse(readFileSync(receipt, "utf8")) as ReadonlyArray<string>
      expect(loaded.some((url) => url.endsWith("/bin/smithers.mjs"))).toBe(true)
      expect(loaded).not.toContain("node:dns/promises")
      expect(loaded).not.toContain("node:dns")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

const builtFastBundle = join(packageRoot, "dist", "bundle-build", "bin.js")
const builtFullBundle = join(packageRoot, "dist", "bundle", "bin.js")
const builtEsmEntry = join(packageRoot, "dist", "esm", "bin.js")
const hasRealBundles = existsSync(builtFastBundle) && existsSync(builtFullBundle) && existsSync(builtEsmEntry)

describe.skipIf(!hasRealBundles)("real precompiled build bundle packaged path", processBudget, () => {
  const stageRealInstallation = (stage: string) => {
    const installed = join(stage, "pkg", "cli")
    mkdirSync(join(installed, "dist", "bundle-build"), { recursive: true })
    mkdirSync(join(installed, "dist", "bundle"), { recursive: true })
    mkdirSync(join(stage, "tmp"), { recursive: true })
    mkdirSync(join(stage, "xdg"), { recursive: true })
    cpSync(binDirectory, join(installed, "bin"), { recursive: true })
    cpSync(join(packageRoot, "package.json"), join(installed, "package.json"))
    cpSync(builtFastBundle, join(installed, "dist", "bundle-build", "bin.js"))
    cpSync(builtFullBundle, join(installed, "dist", "bundle", "bin.js"))
    symlinkSync(join(packageRoot, "dist", "esm"), join(installed, "dist", "esm"), "dir")
    const vendorDir = join(packageRoot, "dist", "vendor")
    if (existsSync(vendorDir)) symlinkSync(vendorDir, join(installed, "dist", "vendor"), "dir")
    symlinkSync(join(packageRoot, "node_modules"), join(installed, "node_modules"), "dir")
    const repoNodeModules = join(packageRoot, "..", "..", "node_modules")
    if (existsSync(repoNodeModules)) symlinkSync(repoNodeModules, join(stage, "node_modules"), "dir")
    return { installed, shim: join(installed, "bin", "smithers.mjs") }
  }

  const realEnv = (stage: string, extra: Readonly<Record<string, string>> = {}): NodeJS.ProcessEnv => ({
    PATH: searchPath,
    HOME: stage,
    TMPDIR: join(stage, "tmp"),
    XDG_DATA_HOME: join(stage, "xdg"),
    NODE_COMPILE_CACHE: join(stage, "compile-cache"),
    VIBELANG_CACHE_DIR: join(stage, "vibelang-cache"),
    ...extra
  })

  it("runs ci and replay on dist/bundle-build/bin.js with shared identity, distinct keys, and parity", () => {
    const stage = realpathSync(mkdtempSync(temporaryDirectoryPrefix))
    try {
      expect(statSync(builtFastBundle).size).toBeLessThan(statSync(builtFullBundle).size)
      const { shim } = stageRealInstallation(stage)
      const workspace = join(stage, "workspace")
      const reportPath = join(stage, "identity-report.json")
      mkdirSync(join(workspace, ".smithers"), { recursive: true })
      writeFileSync(join(workspace, "a.txt"), "hello\n")
      writeFileSync(
        join(workspace, ".smithers", "WORKSPACE.ts"),
        [
          "import { Smithers as S } from \"@smthrs/targets\"",
          "export const Workspace = S.Workspace(\"fast-bundle\", {",
          "  repository: \"git+https://example.invalid/fast-bundle.git\",",
          "  cache: S.Cache({ directory: \".flows\" }),",
          "  host: S.Host({ bins: [\"sh\", \"test\"] })",
          "})"
        ].join("\n") + "\n"
      )
      writeFileSync(
        join(workspace, "PACKAGE.ts"),
        [
          "import { Smithers as S } from \"@smthrs/targets\"",
          "import * as Schema from \"effect/Schema\"",
          "import { writeFileSync } from \"node:fs\"",
          "const address = import.meta.resolve(\"effect/Schema\")",
          "const byUrl = await import(address)",
          "const table = (globalThis as Record<PropertyKey, unknown>)[Symbol.for(\"smthrs/bundle\")] as",
          "  | { readonly url: string } | undefined",
          `writeFileSync(${JSON.stringify(reportPath)}, JSON.stringify({`,
          "  bundleUrl: table?.url ?? null,",
          "  sameEffectSchema: byUrl.Struct === Schema.Struct,",
          "  tokenPresent: process.env[\"SMITHERS_CACHE_TOKEN\"] !== undefined,",
          "  tokenInEnv: \"SMITHERS_CACHE_TOKEN\" in process.env",
          "}))",
          "const one = S.Shell.Test({ shell: \"test -f a.txt\", data: [S.file(\"a.txt\")], sandbox: \"none\" })",
          "const two = S.Shell.Test({ shell: \"test -s a.txt\", data: [S.file(\"a.txt\")], sandbox: \"none\" })",
          "export const Package = S.Package({ targets: { one, two } })"
        ].join("\n") + "\n"
      )

      // 1. Observe loaded modules on `ci //... --plan --format json`: only the fast bundle loads.
      const loadedReceipt = join(stage, "loaded.json")
      const observer = moduleObserver(loadedReceipt)
      const planned = spawnSync(
        process.execPath,
        ["--import", observer, shim, "ci", "//...", "--plan", "--format", "json"],
        { cwd: workspace, encoding: "utf8", timeout: 180_000, env: realEnv(stage) }
      )
      expect(planned.status, `${planned.stdout}\n${planned.stderr}`).toBe(0)
      const loaded = JSON.parse(readFileSync(loadedReceipt, "utf8")) as ReadonlyArray<string>
      expect(loaded).not.toContain("node:dns/promises")
      expect(loaded).not.toContain("node:dns")
      expect(loaded.some((url) => url.endsWith("/dist/bundle-build/bin.js"))).toBe(true)
      expect(loaded.some((url) => url.endsWith("/dist/bundle/bin.js"))).toBe(false)
      expect(loaded.some((url) => url.endsWith("/dist/esm/Cli.js") || url.endsWith("/src/Cli.ts"))).toBe(false)

      // 2. First run executes targets, second run hits cache, and PACKAGE.ts shares the fast bundle's Effect instance.
      const firstRun = spawnSync(process.execPath, [shim, "ci", "//...", "--json"], {
        cwd: workspace,
        encoding: "utf8",
        timeout: 180_000,
        env: realEnv(stage)
      })
      expect(firstRun.status, `${firstRun.stdout}\n${firstRun.stderr}`).toBe(0)
      const firstReport = JSON.parse(firstRun.stdout) as {
        readonly results: ReadonlyArray<{ readonly label: string; readonly status: string; readonly key: string }>
      }
      expect(firstReport.results.map((row) => row.status)).toEqual(["ran", "ran"])

      const identity = JSON.parse(readFileSync(reportPath, "utf8")) as {
        readonly bundleUrl: string | null
        readonly sameEffectSchema: boolean
        readonly tokenPresent: boolean
        readonly tokenInEnv: boolean
      }
      expect(identity.bundleUrl?.endsWith("/dist/bundle-build/bin.js")).toBe(true)
      expect(identity.sameEffectSchema).toBe(true)
      expect(identity.tokenPresent).toBe(false)
      expect(identity.tokenInEnv).toBe(false)

      const secondRun = spawnSync(process.execPath, [shim, "ci", "//...", "--json"], {
        cwd: workspace,
        encoding: "utf8",
        timeout: 180_000,
        env: realEnv(stage)
      })
      expect(secondRun.status, `${secondRun.stdout}\n${secondRun.stderr}`).toBe(0)
      const secondReport = JSON.parse(secondRun.stdout) as {
        readonly results: ReadonlyArray<{ readonly label: string; readonly status: string; readonly key: string }>
      }
      expect(secondReport.results.map((row) => row.status)).toEqual(["hit", "hit"])
      expect(secondReport.results.map((row) => row.key)).toEqual(firstReport.results.map((row) => row.key))

      // Running one of the same tests by label should consume the result from ci.
      const byLabel = spawnSync(process.execPath, [shim, "target", "//:one", "--json"], {
        cwd: workspace,
        encoding: "utf8",
        timeout: 180_000,
        env: realEnv(stage)
      })
      expect(byLabel.status, byLabel.stdout + byLabel.stderr).toBe(0)
      const selected = JSON.parse(byLabel.stdout) as typeof firstReport
      const original = firstReport.results.find((row) => row.label === "//:one")
      expect(original?.key).toBeTruthy()
      expect(selected.results).toMatchObject([{ label: "//:one", status: "hit", key: original?.key }])

      // 3. Cache keys stay distinct across fast bundle, full bundle, and unbundled dist/esm.
      const fullRun = spawnSync(process.execPath, [shim, "ci", "//...", "--json"], {
        cwd: workspace,
        encoding: "utf8",
        timeout: 180_000,
        env: realEnv(stage, { SMITHERS_DISABLE_BUILD_BUNDLE: "1" })
      })
      expect(fullRun.status, `${fullRun.stdout}\n${fullRun.stderr}`).toBe(0)
      const fullReport = JSON.parse(fullRun.stdout) as {
        readonly results: ReadonlyArray<{ readonly status: string; readonly key: string }>
      }
      expect(fullReport.results.map((row) => row.status)).toEqual(["ran", "ran"])
      expect(fullReport.results.map((row) => row.key)).not.toEqual(firstReport.results.map((row) => row.key))

      const esmRun = spawnSync(process.execPath, [shim, "ci", "//...", "--json"], {
        cwd: workspace,
        encoding: "utf8",
        timeout: 180_000,
        env: realEnv(stage, { SMITHERS_DISABLE_BUNDLE: "1" })
      })
      expect(esmRun.status, `${esmRun.stdout}\n${esmRun.stderr}`).toBe(0)
      const esmReport = JSON.parse(esmRun.stdout) as {
        readonly results: ReadonlyArray<{ readonly status: string; readonly key: string }>
      }
      expect(esmReport.results.map((row) => row.status)).toEqual(["ran", "ran"])
      expect(esmReport.results.map((row) => row.key)).not.toEqual(firstReport.results.map((row) => row.key))

      // 4. Replay-shaped external plain workspace-file invocation writes results and hits cache on repeat.
      const replayWs = join(stage, "replay-ws")
      const replayCache = join(stage, "replay-cache")
      const externalPlainDir = join(stage, "replay-decl", ".smithers")
      const externalPlain = join(externalPlainDir, "WORKSPACE.smithers")
      const resultsFile1 = join(stage, "replay-results-1.json")
      const resultsFile2 = join(stage, "replay-results-2.json")
      mkdirSync(replayWs, { recursive: true })
      mkdirSync(externalPlainDir, { recursive: true })
      writeFileSync(join(replayWs, "app.txt"), "replay\n")
      writeFileSync(
        externalPlain,
        [
          "import { Smithers as S } from \"@smthrs/targets\"",
          "export const Workspace = S.Workspace(\"replay-plain\", {",
          "  repository: \"git+https://example.invalid/replay-plain.git\",",
          "  cache: S.Cache({ directory: \".flows\" }),",
          "  host: S.Host({ bins: [\"sh\", \"test\"] })",
          "})",
          "const check = S.Shell.Test({ shell: \"test -f app.txt\", data: [S.file(\"app.txt\")], sandbox: \"none\" })",
          "export const Package = S.Package({ targets: { replayCheck: check } })"
        ].join("\n") + "\n"
      )
      const replayArgs = (resultsFile: string): ReadonlyArray<string> => [
        shim,
        "ci",
        "//:replayCheck",
        "--workspace",
        replayWs,
        "--workspace-file",
        externalPlain,
        "--cache-dir",
        replayCache,
        "--results-file",
        resultsFile,
        "--ui",
        "plain",
        "--jobs",
        "2"
      ]
      const replay1 = spawnSync(process.execPath, replayArgs(resultsFile1), {
        cwd: stage,
        encoding: "utf8",
        timeout: 180_000,
        env: realEnv(stage)
      })
      expect(replay1.status, `${replay1.stdout}\n${replay1.stderr}`).toBe(0)
      const rec1 = JSON.parse(readFileSync(resultsFile1, "utf8")) as {
        readonly results: ReadonlyArray<{ readonly label: string; readonly status: string }>
      }
      expect(rec1.results.map((row) => [row.label, row.status])).toEqual([["//:replayCheck", "ran"]])

      const replay2 = spawnSync(process.execPath, replayArgs(resultsFile2), {
        cwd: stage,
        encoding: "utf8",
        timeout: 180_000,
        env: realEnv(stage)
      })
      expect(replay2.status, `${replay2.stdout}\n${replay2.stderr}`).toBe(0)
      const rec2 = JSON.parse(readFileSync(resultsFile2, "utf8")) as {
        readonly results: ReadonlyArray<{ readonly label: string; readonly status: string }>
      }
      expect(rec2.results.map((row) => [row.label, row.status])).toEqual([["//:replayCheck", "hit"]])

      // 5. Proxy token handoff into real dist/bundle-build/bin.js strips SMITHERS_CACHE_TOKEN before PACKAGE.ts runs.
      const proxyRunner = join(stage, "real-proxy.mjs")
      writeProxyWrapper(proxyRunner, shim, "real-proxy-token")
      const proxied = spawnSync(process.execPath, [proxyRunner, "ci", "//...", "--json"], {
        cwd: workspace,
        encoding: "utf8",
        timeout: 180_000,
        env: realEnv(stage)
      })
      expect(proxied.status, `${proxied.stdout}\n${proxied.stderr}`).toBe(0)
      const afterProxy = JSON.parse(readFileSync(reportPath, "utf8")) as {
        readonly bundleUrl: string | null
        readonly tokenPresent: boolean
        readonly tokenInEnv: boolean
      }
      expect(afterProxy.bundleUrl?.endsWith("/dist/bundle-build/bin.js")).toBe(true)
      expect(afterProxy.tokenPresent).toBe(false)
      expect(afterProxy.tokenInEnv).toBe(false)

      // 6. Unknown flag refusal matches dist/bundle/bin.js byte-for-byte.
      const badFast = spawnSync(process.execPath, [shim, "ci", "--no-such-flag"], {
        cwd: workspace,
        encoding: "utf8",
        timeout: 180_000,
        env: realEnv(stage)
      })
      const badFull = spawnSync(process.execPath, [shim, "ci", "--no-such-flag"], {
        cwd: workspace,
        encoding: "utf8",
        timeout: 180_000,
        env: realEnv(stage, { SMITHERS_DISABLE_BUILD_BUNDLE: "1" })
      })
      expect(badFast.status).toBe(badFull.status)
      expect(badFast.stdout).toBe(badFull.stdout)
      expect(badFast.stderr).toBe(badFull.stderr)
      expect(`${badFast.stdout}${badFast.stderr}`).not.toBe("")
    } finally {
      rmSync(stage, { recursive: true, force: true })
    }
  })
})
