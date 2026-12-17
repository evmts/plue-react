import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { workspaces } from "./graph.mjs";
import { checkedPath, readJson } from "./config.mjs";
import { profilePath } from "./profile.mjs";

// Explicit scratch probes only. Never replace an intervening user edit.
export function probeFile(path) {
  checkedPath(path);
  const info = lstatSync(path);
  if (!info.isFile() || info.nlink !== 1 || !/\.[cm]?[jt]sx?$/.test(path))
    throw Error("Expected an unlinked JS or TS source file: " + path);
  const git = args => execFileSync("git", ["--literal-pathspecs", ...args, "--", path]);
  git(["ls-files", "--error-unmatch"]);
  git(["diff", "--quiet", "HEAD"]);
  const original = readFileSync(path);
  let current = original;
  function replace(content) {
    const next = lstatSync(checkedPath(path));
    if (!next.isFile() || next.nlink !== 1 || next.dev !== info.dev || next.ino !== info.ino ||
        !readFileSync(path).equals(current))
      throw Error("Probe file changed concurrently: " + path);
    writeFileSync(path, content);
    current = content;
  }
  return {
    edit: code => replace(Buffer.concat([original, Buffer.from("\n" + code + "\n")])),
    restore: () => replace(original),
  };
}

export async function measureEdits(values, report) {
  const edits = ["test-edit", "source-edit", "shared-edit"].filter(key => values[key]);
  if (!edits.length) return;
  const baseline = report.phases.fresh.rows.find(row => row.tests)?.tests;
  if (!baseline) throw Error("Edit probes require a configured Bun suite");
  const reference = new Map(baseline.outcomes.map(row => [row[0], JSON.stringify(row)]));
  const packages = [...workspaces().values()].sort((a, b) => b.dir.length - a.dir.length);
  report.edits = {};
  for (const kind of edits) {
    const path = values[kind];
    const test = kind === "test-edit";
    if (test !== reference.has(path)) throw Error("Check the probe kind for " + path);
    const file = probeFile(path);
    async function measure(name, broken = false) {
      const id = "edit-" + crypto.randomUUID();
      const start = performance.now();
      const child = Bun.spawn([process.execPath, join(import.meta.dir, "cli.mjs"), "affected",
        "--jobs=" + values.jobs, "--profile=" + id], {
        stdin: "ignore", stdout: broken ? "pipe" : "inherit", stderr: broken ? "pipe" : "inherit",
      });
      const errors = broken && await Promise.all([child.stdout, child.stderr].map(async stream => {
        let tail = "";
        let found = false;
        for await (const chunk of stream.pipeThrough(new TextDecoderStream())) {
          tail += chunk;
          if (tail.includes("error: smithers intentional failure")) found = true;
          tail = tail.slice(-64);
        }
        return found;
      }));
      const status = await child.exited;
      const wallMs = Math.round(performance.now() - start);
      if (broken) {
        if (!status || !errors.some(Boolean))
          throw Error("Expected the changed test to fail for the injected reason");
        report.edits[name] = { path, wallMs, detected: true };
      } else {
        if (status) throw Error("Edit check failed for " + path);
        const tests = readJson(profilePath(id));
        if (test && !tests.outcomes.some(row => row[0] === path)) throw Error("Changed test was omitted");
        if (tests.outcomes.some(row => reference.get(row[0]) !== JSON.stringify(row)))
          throw Error("Selected test outcomes differ from the fresh run");
        const builds = readJson(profilePath(id + "-build"));
        const owner = packages.find(pkg => path.startsWith(pkg.dir + "/"));
        const build = builds.rows.find(row => row.label === owner?.name + "#build");
        const coverage = !tests.executed ? "no tests selected" :
          !test && build?.status !== "ran" ? "source rebuild unverified" : "measured";
        if (coverage !== "measured") console.warn("[optimize] inconclusive " + kind + " · " + coverage);
        report.edits[name] = { path, wallMs, tests, builds, coverage };
      }
      console.log("[optimize] " + name + " " + wallMs + "ms");
    }
    try {
      file.edit("// Smithers edit probe " + crypto.randomUUID());
      if (test) {
        await measure("prepare-affected");
        file.edit("// Smithers next edit");
      }
      await measure(kind);
      if (test) {
        file.edit('throw new Error("smithers intentional failure")');
        await measure("failure", true);
        file.edit("// Smithers corrected edit");
        await measure("fixed");
      }
    } finally {
      file.restore();
    }
  }
}
