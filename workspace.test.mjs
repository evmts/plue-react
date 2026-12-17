import { afterEach, expect, test } from "bun:test";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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

test("onboarding measures real checks and reuses only declared inputs", () => {
  const { run, path, write } = fixture();
  const scan = "ci#scan";
  write("packages/b/package.json", { name: "b" });
  write("packages/a/src/x.ts", "good");
  write("scanner.sh", 'test "$(cat packages/a/src/x.ts)" = good && ! test -e packages/b/src/bad.ts');
  write("smithers.bun.json", {
    checks: {
      scan: { after: [], run: [["sh", "scanner.sh"]], inputs: ["scanner.sh"], workspaceSources: true, offline: true },
      live: { after: [], run: [["true"]] },
    },
    tests: { dir: "packages/a", files: ["tests/*.test.ts"], offline: true },
  });
  write("packages/a/tests/a.test.ts", 'import {test} from "bun:test"; test("works", () => {})');
  write("packages/a/tests/b.integration.test.ts", 'import {test} from "bun:test"; test.skip("external", () => {})');
  expect(run("optimize --jobs=1")).toContain("optimization.json");
  const { complete, phases } = JSON.parse(readFileSync(path(".smithers-cache/profile-optimization.json")));
  expect(complete).toBeTrue();
  const row = (phase, label) => phases[phase].rows.find(r => r.label === label);
  expect(row("control", scan).status).toBe("ran");
  expect(row("warm", scan).status).toBe("hit");
  expect(row("warm", "ci#live").reason).toBe("reuse not declared");
  expect(row("warm", "ci#tests").tests).toMatchObject({ executed: 1, reused: 1 });
  expect(phases.warm.ranking).toContain(scan);
  const cmd = "ci --incremental --jobs=1";
  const cached = "verified " + scan;
  expect(run(cmd)).toContain(cached);
  write("packages/a/src/x.ts", "bad");
  expect(run(cmd, 1)).not.toContain(cached);
  write("packages/a/src/x.ts", "good");
  write("packages/b/src/bad.ts", "bad");
  expect(run(cmd, 1)).not.toContain(cached);
  rmSync(path("packages/b/src/bad.ts"));
  expect(run(cmd)).toContain(cached);
  write("packages/b/package.json", { name: "b", engines: { node: ">=18" } });
  expect(run(cmd)).not.toContain(cached);
  expect(run(cmd)).toContain(cached);
  write("scanner.sh", "exit 1");
  expect(run(cmd, 1)).not.toContain(cached);
  expect(run("optimize", 1)).toContain("scanner.sh");
  expect(JSON.parse(readFileSync(path(".smithers-cache/profile-optimization.json"))).complete).toBeFalse();
}, 30000);

test("overlapping work and per-file outcome mismatch", async () => {
  const { analyze, compareRuns } = await import("./index.mjs");
  const profile = analyze([
    { label: "a", dependencies: [], ms: 70 },
    { label: "b", dependencies: [], ms: 80 },
    { label: "c", dependencies: ["a"], ms: 40, tests: { outcomes: [["one", 1, 0], ["two", 0, 1]] } },
  ], 115);
  expect(profile.critical).toEqual({ path: ["a", "c"], ms: 110 });
  expect(profile.rows[1].slackMs).toBe(30);
  const changed = structuredClone(profile);
  changed.rows[2].tests.outcomes = [["one", 0, 1], ["two", 1, 0]];
  expect(() => compareRuns(profile, changed)).toThrow("outcomes differ");
});

test("generic setup profiles builds without claiming CI or writing the project", () => {
  const { run, path } = fixture();
  run("init --write");
  const before = readFileSync(path("smithers.bun.json"), "utf8");
  expect(run("optimize")).toContain("build and lint only");
  expect(readFileSync(path("smithers.bun.json"), "utf8")).toBe(before);
  expect(run("check --profile=../outside", 1)).toContain("simple profile");
  expect(run("check --profile=clean")).toContain("3 cached");
  expect(JSON.parse(readFileSync(path(".smithers-cache/profile-clean.json"))).rows.every(row => row.status === "hit")).toBeTrue();
}, 10000);

test("timed edit probes expose a failing test, restore files and refuse dirty inputs", () => {
  const { run, path, write, invoke } = fixture();
  write("smithers.bun.json", { packages: { "packages/b": { after: ["packages/a"] } },
    tests: { dir: "packages/a", files: ["tests/*.test.ts"], offline: true } });
  const file = "packages/a/tests/edit.test.ts";
  const text = 'import { test, expect } from "bun:test"; import { value } from "../src"; test("probe", () => expect(value).toBe(42))';
  write(file, text);
  write("packages/a/src.ts", 'import {two} from "../../packages/b/shared"; export const value = 40 + two;');
  write("packages/b/shared.ts", "export const two = 2;");
  write(".gitignore", ".smithers-cache/\ndist/\n");
  invoke(["git", "add", "."]);
  invoke(["git", "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial"]);
  const args = "optimize --jobs=2 --test-edit=" + file;
  run(args + " --source-edit=packages/a/src.ts --shared-edit=packages/b/shared.ts");
  const { edits } = JSON.parse(readFileSync(path(".smithers-cache/profile-optimization.json")));
  expect(edits.failure.detected).toBeTrue();
  expect(edits.fixed.tests.cases.pass).toBe(1);
  expect(edits["source-edit"].coverage).toBe("measured");
  expect(edits["shared-edit"].coverage).toBe("measured");
  expect(edits["source-edit"].builds.ranking).toContain("a#build");
  expect(edits["shared-edit"].builds.ranking).toContain("b#build");
  expect(invoke(["git", "diff"])).toBe("");
  write(file, text + "\n// user edit");
  run(args, 1);
  expect(readFileSync(path(file), "utf8")).toEndWith("// user edit");
}, 30000);


test("a replaced hard link and cached report cannot be overwritten by a probe", async () => {
  const { probeFile } = await import("./probes.mjs");
  const { run, path, write, invoke, cwd } = fixture();
  expect(run("check --profile=optimization", 1)).toContain("Reserved");
  write("packages/a/file.ts", "original");
  invoke(["git", "add", "."]);
  invoke(["git", "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial"]);
  const previous = process.cwd();
  try {
    process.chdir(cwd);
    const probe = probeFile("packages/a/file.ts");
    probe.edit("// edit");
    linkSync(path("packages/a/file.ts"), path("protected"));
    expect(probe.restore).toThrow("concurrently");
    expect(readFileSync(path("protected"), "utf8")).toContain("// edit");
  } finally {
    process.chdir(previous);
  }
});
