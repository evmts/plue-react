// The public pin describes installable packages. Cutting a local candidate
// must never advance it. Update checked-in inputs AND their static projections
// so that plain GitHub Markdown and agent prompts work without a build.
import { globSync, lstatSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("../../../", import.meta.url))
const project = "apps/site/src/data/project.json"
const number = String.raw`(?:0|[1-9]\d*)`
const version = String.raw`${number}\.${number}\.${number}(?:-rc\.${number})?`
const exact = new RegExp("^" + version + "$")
const spec = new RegExp(String.raw`(smithers-ci@|@smthrs/(?:[\w-]+|<name>)@|^ARG SMITHERS_VERSION=)${version}(?![\w+-]|\.[\w])`, "gm")
const paths = [
  project, "README.md", "PRERELEASE.md", "docs/blog/smithers-ci-launch.md", "docs/libraries.md",
  "apps/bazel-site/site/index.html", "apps/sh/infra/sandbox/Dockerfile",
  "apps/site/docs/app/{pages/*.md,diagrams/install-paths.*}", "apps/site/docs/{installation,reference/api/index}.mdx",
  "apps/site/public/{llms-full.txt,docs/*.md}", "apps/site/src/content/docs/docs/{*.md,installation.mdx,reference/api/index.mdx}",
  "apps/site/src/data/landingCopy.ts", "apps/site/scripts/{built-site.test,quickstart-accuracy.test}.mjs",
  "packages/ci/{README.md,docs/**/*.md,docs/splash/index.html,scripts/npm-readme.md,scripts/site/*.{svg,md}}",
  "packages/ci/test/package/registry.test.ts", "packages/ci/evals/customer-onboarding/{prompt,runner}.ts",
  ".smithers/flows/evals/customer-onboarding/runtime.ts",
  "packages/smithers/{README.md,docs/{README,installation,guides/change-code}.md}",
  "packages/smithers/flows/docs/{README,installation,quickstart,concepts/how-it-works}.md",
  "packages/smithers/flows/docs/guides/*.md"
]

export function installedPin(dir = root) {
  const cli = JSON.parse(readFileSync(join(dir, project), "utf8")).install.cli
  const pin = cli.match(/^npm install -g @smthrs\/cli@(\S+)$/)?.[1]
  if (!pin || !exact.test(pin)) throw Error("Expected an exact public CLI version")
  return pin
}

// Only onboarding recommendations follow the repository runtime. Platform
// minimums, example matrix jobs and release evidence have separate meanings.
const onboarding = new Set([
  "packages/ci/README.md", "packages/ci/docs/README.md", "packages/ci/docs/getting-started/quickstart.md",
  "packages/ci/docs/reference/cli.md", "packages/ci/docs/splash/index.html", "packages/ci/scripts/npm-readme.md",
  "packages/ci/scripts/site/onboarding-prompt.md"
])
const runtimeCopy = (path, text, runtime) => {
  if (onboarding.has(path)) return text.replace(/\b(Node(?:\.js)? )\d+\.\d+\.\d+\b/g, (_, prefix) => prefix + runtime)
  if (path.startsWith("apps/site/")) {
    return text.replace(/(bubblewrap.{0,40}Node\.js )\d+\.\d+(?:\.\d+)?(?: or newer)?/g, (_, prefix) => prefix + runtime)
  }
  return text
}

export function projections(dir, pin, runtime = readFileSync(join(root, ".node-version"), "utf8").trim()) {
  if (!/^\d+\.\d+\.\d+$/.test(runtime)) throw Error("Invalid Node release")
  if (!exact.test(pin)) throw Error("Invalid public version")
  const changes = new Map()
  for (const path of new Set(globSync(paths, { cwd: dir }))) {
    const file = join(dir, path)
    if (!lstatSync(file).isFile()) throw Error("Unexpected install destination " + path)
    const original = readFileSync(file, "utf8")
    const [active, ...history] = original.split("## Historical release evidence")
    const copy = runtimeCopy(path.replaceAll("\\", "/"), active, runtime)
    const text = [copy.replace(spec, (_, prefix) => prefix + pin), ...history].join("## Historical release evidence")
    if (text !== original) changes.set(path, text)
  }
  return changes
}

async function manifest(name, tag, get = fetch) {
  // The static site builder only needs installedPin. Load the registry reader on refresh.
  const { npmManifest } = await import("../../../.smithers/flows/evidence/state/Sources.ts")
  const url = "https://registry.npmjs.org/" + encodeURIComponent(name) + "/" + tag
  const response = await get(url, { signal: AbortSignal.timeout(20000), redirect: "error" })
  const pkg = await npmManifest(response, name, tag)
  if (!exact.test(pkg.version)) throw Error("Invalid package " + name)
  return pkg
}

const packages = ["smithers-ci", "@smthrs/cli", "smthrs"]

function checkRelease([ci, cli, wrapper], pin, tag) {
  if (ci.version !== pin || cli.version !== pin || wrapper.version !== pin ||
    !ci.declares("smithers-ci") || !cli.declares("smthrs") || !cli.declares("smithers") ||
    !wrapper.declares("smthrs") || !wrapper.declares("smithers") ||
    !ci.pins("@smthrs/cli", pin) || !wrapper.pins("@smthrs/cli", pin)) {
    throw Error("Incomplete npm release for " + tag)
  }
}

export async function publishedPin(current, get = fetch) {
  const latest = await manifest("smithers-ci", "latest", get)
  // Read each tag once. During bootstrap only a preview may come from next.
  const tag = latest.version.startsWith("0.") ? "next" : "latest"
  const tagged = await Promise.all(packages.map(name =>
    name === "smithers-ci" && tag === "latest" ? latest : manifest(name, tag, get)
  ))
  const pin = tagged[0].version
  if (pin.startsWith("0.") || (tag === "next") !== pin.includes("-rc.")) {
    throw Error("Unexpected npm release channel for " + tag)
  }
  checkRelease(tagged, pin, tag)
  // The commands install exact versions. A dist-tag can propagate before those records do.
  const pinned = await Promise.all(packages.map(name => manifest(name, pin, get)))
  checkRelease(pinned, pin, pin)
  for (const [i, pkg] of pinned.entries()) {
    if (!pkg.integrity || pkg.integrity !== tagged[i].integrity) {
      throw Error("Inconsistent npm integrity for " + packages[i])
    }
  }
  const order = v => {
    const [major, minor, patch, rc = Infinity] = v.split(/\.|-rc\./).map(Number)
    return [major, minor, patch, rc]
  }
  const before = order(current), after = order(pin)
  const i = after.findIndex((n, index) => n !== before[index])
  if (i >= 0 && after[i] < before[i]) throw Error("Refusing an automatic rollback")
  return pin
}

if (import.meta.main) {
  const current = installedPin()
  const refresh = process.argv.includes("--refresh")
  const pin = refresh ? await publishedPin(current) : current
  const changes = projections(root, pin)
  // Catch a partially propagated set before changing any tracked file.
  if (refresh && current !== pin) {
    const names = new Set()
    for (const text of changes.values()) {
      for (const match of text.matchAll(/(@smthrs\/[\w-]+)@([\d.]+(?:-rc\.\d+)?)/g)) {
        if (match[2] === pin && !packages.includes(match[1])) names.add(match[1])
      }
    }
    for (const name of names) {
      const pkg = await manifest(name, pin)
      if (pkg.version !== pin || !pkg.integrity) throw Error("Missing public package " + name)
    }
  }
  if (refresh || process.argv.includes("--write")) {
    for (const [path, text] of changes) writeFileSync(join(root, path), text)
  } else if (changes.size) throw Error("Stale public commands in " + [...changes.keys()].join(", "))
  console.log("Public install", pin, changes.size, "changed files")
}
