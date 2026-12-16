import { readdirSync, readFileSync, renameSync } from "node:fs";
import { optionalJson, checkedPath } from "./config.mjs";
import { workspaces } from "./graph.mjs";

const hash = data => new Bun.CryptoHasher("sha256").update(data).digest("hex");

// Reuse only a fully successful offline suite from this trusted worker.
// Integration tests and every skipped file run again. Include ignored fixtures,
// test helpers, generated artifacts, and sibling source imports in addition to
// the Smithers build key. Never persist environment values or test output.
export function offlineReceipt(build, files, suite) {
  const tree = new Bun.CryptoHasher("sha256");
  tree.update(JSON.stringify([build, process.cwd(), process.execPath, Bun.revision,
    Object.entries(process.env).filter(([name]) => !["SHLVL", "_"].includes(name)).sort()]));
  function visit(path) {
    for (const entry of readdirSync(path, { withFileTypes: true }).sort((a,b) => a.name.localeCompare(b.name))) {
      const file = path + "/" + entry.name;
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      if (entry.isDirectory()) visit(file);
      else if (entry.isFile()) tree.update(JSON.stringify([file, hash(readFileSync(file))]));
      else throw Error("Untracked link " + file);
    }
  }
  for (const path of ["package.json", "bun.lock", "bunfig.toml", "tsconfig.base.json", ".env", ".env.local", ".env.test", ".env.test.local"]) {
    try { tree.update(JSON.stringify([path, hash(readFileSync(path))])); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  const packages = workspaces();
  const deps = new Set([[...packages.values()].find(pkg => pkg.dir === suite.dir).name]);
  for (const name of deps) {
    const pkg = packages.get(name);
    visit(pkg.dir);
    for (const dep of pkg.deps) deps.add(dep);
  }
  for (const dir of suite.fixtures ?? []) visit(checkedPath(dir));
  const key = tree.digest("hex");
  const path = ".smithers-cache/web-success.json";
  let hits = new Map();
  const saved = optionalJson(path);
  if (saved) {
    const { data, digest } = saved;
    const row = JSON.parse(data);
    if (digest === hash(data) && row.key === key && row.passes.every(([file, count]) =>
      files.includes(file) && !file.includes(".integration.") && Number.isSafeInteger(count) && count > 0)) {
      hits = new Map(row.passes);
    }
  }
  return {
    hits,
    async save(passes) {
      const data = JSON.stringify({ key, passes });
      const tmp = path + "." + process.pid;
      await Bun.write(tmp, JSON.stringify({ data, digest: hash(data) }));
      renameSync(tmp, path);
    },
  };
}
