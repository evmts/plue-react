/** What one CLI process evaluates before it can answer. */
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { expect, it } from "vitest"
import { packageVersion } from "../src/Version.ts"
import { childEnvironment } from "./support/node-child.ts"

const cli = fileURLToPath(new URL("../bin/smithers.mjs", import.meta.url))

// Every subprocess test, and every user command, pays for the module graph.
// The `@effect/platform-node` barrel re-exports NodeRedis and the cluster
// sockets, so importing one Node service through it evaluated the Redis
// client and its four module families (about 640 modules) in every process.
it("starts without evaluating the platform barrel or the Redis client", () => {
  const root = mkdtempSync(join(tmpdir(), "smthrs-startup-modules-"))
  const receipt = join(root, "modules.json")
  const observe = "data:text/javascript," + encodeURIComponent(`
import { registerHooks } from "node:module";
import { writeFileSync } from "node:fs";
const loaded = new Set();
registerHooks({ load(url, context, next) { loaded.add(url); return next(url, context) } });
process.on("exit", () => writeFileSync(${JSON.stringify(receipt)}, JSON.stringify([...loaded])));
`)
  try {
    // `--help` loads the command tree; `--version` alone is answered before it.
    const result = spawnSync(process.execPath, ["--import", observe, cli, "--help"], {
      env: childEnvironment({ ...process.env, HOME: root, XDG_CONFIG_HOME: join(root, "config") }),
      encoding: "utf8"
    })
    expect(result.status, result.stderr).toBe(0)
    const loaded: ReadonlyArray<string> = JSON.parse(readFileSync(receipt, "utf8"))
    expect(loaded.some((url) => url.includes("/@effect/platform-node/dist/NodeServices.js"))).toBe(true)
    expect(loaded.filter((url) => url.endsWith("/@effect/platform-node/dist/index.js"))).toEqual([])
    expect(loaded.filter((url) => /\/(@redis\/|redis\/dist\/)/.test(url))).toEqual([])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// `--version` is what a script asks first and what an agent asks to see whether
// the tool is there. It prints the manifest's version, so it needs no command.
it("answers --version without loading a command", () => {
  const root = mkdtempSync(join(tmpdir(), "smthrs-startup-version-"))
  const receipt = join(root, "modules.json")
  const observe = "data:text/javascript," + encodeURIComponent(`
import { registerHooks } from "node:module";
import { writeFileSync } from "node:fs";
const loaded = new Set();
registerHooks({ load(url, context, next) { loaded.add(url); return next(url, context) } });
process.on("exit", () => writeFileSync(${JSON.stringify(receipt)}, JSON.stringify([...loaded])));
`)
  try {
    const result = spawnSync(process.execPath, ["--import", observe, cli, "--version"], {
      env: childEnvironment({ ...process.env, HOME: root, XDG_CONFIG_HOME: join(root, "config") }),
      encoding: "utf8"
    })
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toBe(`${packageVersion}\n`)
    const loaded: ReadonlyArray<string> = JSON.parse(readFileSync(receipt, "utf8"))
    expect(loaded.some((url) => url.endsWith("/src/bin.ts"))).toBe(true)
    expect(loaded.filter((url) => /\/src\/(?:Cli|cli\/Entry|cli\/LegacyBin)\.ts$/.test(url))).toEqual([])
    expect(loaded.filter((url) => url.includes("/effect-resolution.js"))).toEqual([])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// Only the bare question takes the short way: with anything beside it, the
// command tree decides, as it decides whose `--version` a command-local option is.
it.each([
  [["--version", "--json"]],
  [["--json", "--version"]]
])("lets the command tree answer %j", (args) => {
  const root = mkdtempSync(join(tmpdir(), "smthrs-startup-version-"))
  try {
    const result = spawnSync(process.execPath, [cli, ...args], {
      env: childEnvironment({ ...process.env, HOME: root, XDG_CONFIG_HOME: join(root, "config") }),
      encoding: "utf8"
    })
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain(packageVersion)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// Assert the load order instead of a wall-clock threshold on shared runners.
// The enum needs the declaration compiler even when the CLI itself does not.
it("loads the build CLI natively and enables transforms for workspace declarations", () => {
  const root = mkdtempSync(join(tmpdir(), "smthrs-startup-build-"))
  const receipt = join(root, "bootstrap.json")
  const observe = "data:text/javascript," + encodeURIComponent(`
import { registerHooks } from "node:module";
import { writeFileSync } from "node:fs";
const pending = Symbol.for("smthrs/effect-resolution-typescript-bootstrap");
let deferred = false;
const optional = [
  "/platform-node/src/NativeRuntime.ts",
  "/platform-node/src/DestinationProxy.ts",
  "/platform-node/src/NodeSfsWorkspace.ts",
  "/sandbox/src/index.ts"
];
const unexpected = [];
registerHooks({ load(url, context, next) {
  if (optional.some(path => url.endsWith(path))) unexpected.push(url);
  if (url.endsWith("/build-cli/src/Cli.ts")) deferred = typeof globalThis[pending] === "function";
  return next(url, context);
} });
process.on("exit", () => writeFileSync(${JSON.stringify(receipt)}, JSON.stringify({
  unexpected, deferred, promoted: globalThis[pending] === undefined, project: process.env.VIBELANG_PROJECT
})));
`)
  try {
    mkdirSync(join(root, ".smithers"))
    writeFileSync(
      join(root, ".smithers", "WORKSPACE.ts"),
      `import { Smithers as S } from "@smthrs/targets"
export const Workspace = S.Workspace("startup", {
  repository: "https://example.invalid/startup",
  cache: S.Cache({ directory: ".flows" }),
  host: S.Host({ bins: ["sh"] })
})
`
    )
    writeFileSync(
      join(root, "PACKAGE.ts"),
      `import { Smithers as S } from "@smthrs/targets"
enum Target { Check = "startupCheck" }
export const Package = S.Package({ targets: { [Target.Check]: S.Shell.Test({ shell: "true", sandbox: "none" }) } })
`
    )
    const result = spawnSync(
      process.execPath,
      ["--import", observe, cli, "ci", "//:startupCheck", "--plan", "--json"],
      {
        cwd: root,
        env: childEnvironment({
          PATH: process.env.PATH,
          HOME: root,
          VIBELANG_CACHE_DIR: join(root, "cold"),
          VIBELANG_REGISTER_DEBUG: "1"
        }),
        encoding: "utf8"
      }
    )
    expect(result.status, result.stdout + result.stderr).toBe(0)
    expect(result.stdout).toContain("//:startupCheck")
    // A fresh checkout compiles the imported projects without warming every
    // package reachable through the full CLI. Leave no project override behind.
    expect(result.stderr).not.toContain("vibelang/register: prefill:")
    // Planning does not allocate a workspace or start a destination broker.
    expect(JSON.parse(readFileSync(receipt, "utf8"))).toEqual({ unexpected: [], deferred: true, promoted: true })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
