/**
 * Executable declaration template for a Bun workspace.
 * @since 1.0.0
 */

/**
 * Workspace declaration evaluated only by the build CLI in a trusted project.
 * @category templates
 * @since 1.0.0
 */
export const graph = String.raw`import { existsSync, globSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { Smithers as S } from "@smthrs/targets";

const root = join(import.meta.dirname, "..");
const read = (path: string) => JSON.parse(readFileSync(join(root, path), "utf8"));
const manifest = read("package.json");
const members: string[] = manifest.workspaces;
if (members.some(dir => dir.startsWith("/") || dir.includes("..") || dir.includes("\\"))) {
  throw new Error("Expected repository-relative workspace members");
}
const packages = globSync(members.map((dir: string) => dir + "/package.json"), {
  cwd: root, exclude: ["**/node_modules/**"],
}).sort().map(path => ({ ...read(path), dir: dirname(path) }));
const byName = new Map(packages.map(pkg => [pkg.name, pkg] as const));
const dirs = packages.map(pkg => pkg.dir.replaceAll("/", "_"));
if (new Set(dirs).size !== dirs.length) throw new Error("Duplicate workspace label");
if (!packages.length || byName.size !== packages.length) throw new Error("Missing or duplicate workspace packages");

type Task = ReturnType<typeof S.Shell.Build>;
const tasks: Record<string, Task> = {};
const groups = ["build", "test", "lint", "dev", "doc", "doc:documenter"];
const reserved = new Set(groups.map(name => name.replaceAll(":", "_")));
const labels = new Map<string, string>();
function label(dir: string, task: string): string {
  const id = JSON.stringify([dir, task]);
  const known = labels.get(id);
  if (known !== undefined) return known;
  const base = task.replaceAll(":", "_") + "_" + dir.replaceAll("/", "_");
  let key = base;
  for (let i = 2; reserved.has(key); i++) key = base + "_" + i;
  reserved.add(key);
  labels.set(id, key);
  return key;
}
const group = (data: Task[]) => S.Shell.Build({ shell: ":", cache: false, sandbox: "none", data });
const active = new Set<string>();
const tools = [S.Host.bin("node"), S.Host.bin("bun")];
const inheritEnv = ["HOME", "NODE_OPTIONS", "CI", "BUILD_SETUP_ENABLED", "CARGO_HOME", "RUSTUP_HOME", "CARGO_BUILD_JOBS", "GITHUB_PATH"];

// Each dependency builds before its consumer, including through scriptless packages.
function target(pkg: typeof packages[number], task: string): Task {
  const key = label(pkg.dir, task);
  if (tasks[key]) return tasks[key];
  if (active.has(key)) throw new Error("Workspace cycle at " + key);
  active.add(key);
  const deps = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies, ...pkg.optionalDependencies })
    .filter(name => byName.has(name)).sort().map(name => target(byName.get(name), "build"));
  const before = task === "doc:documenter" ? [target(pkg, "doc:extractor")]
    : ["test", "doc", "doc:extractor"].includes(task) ? [target(pkg, "build")] : deps;
  const outputs = task === "build" ? outputDirs[pkg.dir] : undefined;
  const command = ["run", "--cwd", pkg.dir, task];
  const privateTest = task === "test" && existsSync(join(root, ".github/scripts/run-private-tests.sh"));
  tasks[key] = !pkg.scripts?.[task] ? group(before) : S.Shell.Build({
    bin: S.Host.bin(privateTest ? "bash" : "bun"),
    args: privateTest ? [".github/scripts/run-private-tests.sh", "bun", ...command] : command,
    tools, inheritEnv, sandbox: "none",
    ...(task === "dev" ? { timeout: "24h" } : {}),
    data: [...before, ...common, S.glob("//" + pkg.dir + "/**/*", {
      exclude: ["dist", "build", "node_modules", ...(outputs ?? [])].map(name => "//" + pkg.dir + "/" + name + "/**"),
    })],
    ...(outputs ? { outDirs: outputs.map(dir => "//" + pkg.dir + "/" + dir) } : { cache: false }),
  });
  active.delete(key);
  return tasks[key];
}

// Only restore outputs whose paths and shared inputs the project declares.
const settings = existsSync(join(import.meta.dirname, "build.json")) ? read(".smithers/build.json") : {};
const outputDirs: Record<string, string[]> = settings.outputs ?? {};
const common = [S.file("//.smithers/PACKAGE.ts"), S.file("//.smithers/WORKSPACE.ts"),S.file("//bun.lock"), S.file("//package.json"), S.file("//.smithers/bun.lock"),
  ...(settings.inputs ?? []).map((path: string) => S.glob("//" + path))];
for (const name of groups) {
  const members = packages.map(pkg => target(pkg, name));
  tasks[name.replaceAll(":", "_")] = group(members);
}

export const Package = S.Package({ targets: tasks });
`
