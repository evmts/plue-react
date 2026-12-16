import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { validate, localPath } from "./config.mjs";

const dirs = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function fixture() {
  const cwd = mkdtempSync(join(tmpdir(), "smithers-bun-"));
  dirs.push(cwd);
  const path = file => join(cwd, file);
  function write(file, data) {
    mkdirSync(dirname(path(file)), { recursive: true });
    writeFileSync(path(file), typeof data === "string" ? data : JSON.stringify(data));
  }
  function invoke(argv, expected = 0) {
    const child = Bun.spawnSync(argv, { cwd, stdout: "pipe", stderr: "pipe" });
    const log = child.stdout.toString() + child.stderr.toString();
    expect(child.exitCode, log).toBe(expected);
    return log;
  }
  const run = (args, code) => invoke([process.execPath, join(import.meta.dir, "cli.mjs"), ...args.split(" ")], code);
  invoke(["git", "init", "-q"]);
  write("package.json", { name: "demo", workspaces: ["packages/*"] });
  write("packages/a/package.json", { name: "a", scripts: {
    build: "mkdir -p dist && cp src.txt dist/output", lint: "test ! -f tests/bad",
  } });
  write("packages/a/src.txt", "hello");
  write("packages/b/package.json", { name: "b", scripts: { build: "mkdir -p dist && cp ../a/dist/output dist/output" } });
  write("turbo.json", { tasks: { "b#build": { dependsOn: ["^build", "a#build"] } } });
  write(".gitignore", ".smithers-cache/\n");
  return { cwd, path, write, run, invoke };
}

test("setup copies only supported build edges, never runs scripts or overwrites config", () => {
  const { run, path, write } = fixture();
  expect(run("init")).toContain("Build and lint draft");
  expect(existsSync(path("smithers.bun.json"))).toBeFalse();
  expect(run("init --write --pin=no", 1)).toContain("pinned Smithers");
  write(".gitignore", "dist/");
  run("init --write");
  expect(readFileSync(path(".gitignore"), "utf8")).toBe("dist/\n/.smithers-cache/\n");
  expect(run("init --write", 1)).toContain("already exists");
  expect(JSON.parse(run("check --dry-run")).find(row => row.label === "b#build").dependencies).toEqual(["a#build"]);
  expect(existsSync(path("packages/a/dist"))).toBeFalse();
  expect(run("ci", 1)).toContain("No CI checks");
});

test("reject invalid settings, links, cycles and unknown prerequisites", () => {
  for (const path of ["", "/tmp", "../tmp", "src/../foo", "src//a", "node_modules", ".git/config"]) {
    expect(() => localPath(path)).toThrow();
  }
  expect(() => validate({ checks: { unit: { run: [["true"]], offline: true } } })).toThrow();
  const { run, path, write } = fixture();
  write("smithers.bun.json", { packages: { "packages/later": { optional: true }, "packages/now": {} } });
  expect(run("check --dry-run", 1)).toContain("Unknown workspace packages/now");
  write("smithers.bun.json", { packages: { "packages/a": { after: ["packages/b"] }, "packages/b": { after: ["packages/a"] } } });
  expect(run("check --dry-run", 1)).toContain("cycle");
  symlinkSync("../b", path("packages/a/dist"));
  expect(run("check --dry-run", 1)).toContain("symlink");
});

test("repair outputs, propagate edits and keep excluded build inputs in the lint key", () => {
  const { run, write, path } = fixture();
  write("smithers.bun.json", { packages: { "packages/a": { exclude: ["tests"] }, "packages/b": { after: ["packages/a"] } } });
  expect(run("check")).toContain("3 ran");
  rmSync(path("packages/a/dist"), { recursive: true });
  expect(run("check")).toContain("3 cached (1 restored)");
  expect(readFileSync(path("packages/a/dist/output"), "utf8")).toBe("hello");
  write("packages/a/src.txt", "changed");
  run("check");
  expect(readFileSync(path("packages/b/dist/output"), "utf8")).toBe("changed");
  write("packages/a/tests/bad", "");
  expect(run("check", 1)).toContain("a#lint");
}, 20000);

test("tracked files prevent cleanup even on a warm hit", () => {
  const { run, write, path, invoke } = fixture();
  write("smithers.bun.json", { packages: { "packages/a": { clean: true } } });
  run("build --filter=a");
  write("packages/a/dist/output", "hand edit");
  invoke(["git", "add", "packages/a/dist/output"]);
  expect(run("build --filter=a", 1)).toContain("tracked outputs");
  expect(readFileSync(path("packages/a/dist/output"), "utf8")).toBe("hand edit");
}, 15000);

test("run the wrapper, isolate homes, verify offline reuse, and rerun failures", () => {
  const { run, write } = fixture();
  write("smithers.bun.json", { testWrapper: "private.sh", packages: { "packages/b": { after: ["packages/a"] } },
    tests: { dir: "packages/a", files: ["tests/*.test.ts"], home: "TEST_HOME", offline: true } });
  write("private.sh", 'export WRAPPED=yes\n"$@"\n');
  const pass = `import { test, expect } from "bun:test";
    test("isolated", () => {expect(process.env.WRAPPED).toBe("yes");expect(process.env.HOME).toBe(process.env.TEST_HOME)})`;
  write("packages/a/tests/one.test.ts", pass);
  write("packages/a/tests/two.test.ts", pass);
  const cmd = "ci --incremental --jobs=1";
  expect(run(cmd)).toContain("Passed 2");
  expect(run(cmd)).toContain("REUSED packages/a/tests/one.test.ts");
  expect(run(cmd + " --force")).not.toContain("REUSED");
  write("packages/a/tests/one.test.ts", 'import {test} from "bun:test"; test("fails", () => {throw Error("fail")})');
  expect(run(cmd, 1)).toContain("FAIL packages/a/tests/one.test.ts");
  expect(run(cmd, 1)).not.toContain("REUSED");
}, 30000);
