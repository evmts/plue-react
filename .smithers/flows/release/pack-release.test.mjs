import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { chmod, cp, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join, resolve, sep } from "node:path"
import test from "node:test"
import { gunzipSync } from "node:zlib"
import { pathToFileURL } from "node:url"
import { parse, stringify } from "yaml"
import { checkInstalledBins, cliBins } from "./dist-tag-request.mjs"
import { assertBundle, assertExportTargets, assertPackedExportTargets, isLocalSecret } from "./packed-export-targets.mjs"
import {
  assertEffectPins,
  effectDeclarations,
  effectLockVersions,
  EXPECTED_EFFECT_VERSION,
  installedEffectResolutions,
  SUPPORTED_EFFECT_RANGE,
  UNSUPPORTED_EFFECT_VERSION
} from "../../../packages/repo-targets/contracts/check-single-effect-version.mjs"
import {
  assertBuilt,
  defaultBindings,
  dependencyOrder,
  esmOnlyModules,
  packArguments,
  packResultFilename,
  pinFlowsQuickstart,
  publicationManifest,
  stagePackage,
  publishedPackages,
  readWorkspaceManifests,
  releaseGroups,
  runPackCommand,
  sourceChanges,
  sourceRevision,
  workspaceDependencies,
  workspaces
} from "./pack-release.mjs"
import { repoRoot } from "../../../packages/repo-targets/scripts/workspace-packages.mjs"
import { publishPlan } from "./publish-release.mjs"
import { publicInstallVersion } from "./set-release-version.mjs"
import { linuxHelperElfProblem, maxLinuxGlibcVersion, verifyPackagedNativeHelpers } from "./release-native-helpers.mjs"

// `workspaces` reads and validates a workspace tree, so this suite reads the
// real one once and every case below asserts over that single order.
const packedWorkspaces = workspaces()
const releaseVersion = JSON.parse(readFileSync(join(repoRoot, "packages/smithers/package.json"), "utf8")).version

test("a failed packing command retains the package manager's stdout diagnostic", async () => {
  await assert.rejects(runPackCommand(process.execPath, ["-e", 'process.stdout.write("ERR_PNPM_FIXTURE: workspace link is unresolved\\n"); process.exit(7)']),
    /exited with 7:\nERR_PNPM_FIXTURE: workspace link is unresolved/)
  assert.equal(await runPackCommand(process.execPath, ["-e", 'process.stdout.write("packed\\n")']), "packed\n")
})
const workflow = (name) => readFileSync(join(repoRoot, ".github", "workflows", name), "utf8")

/**
 * The step blocks of one job in a common YAML spelling. The generated CI
 * quotes keys and values while the handwritten release workflow does not;
 * parsing both preserves every setting without treating quoting as drift.
 */
const jobSteps = (source, job, normalize = (step) => step) => {
  const declared = parse(source).jobs?.[job]
  assert.ok(declared !== undefined, `${job} is not a job in this workflow`)
  const steps = declared.steps
  assert.ok(Array.isArray(steps) && steps.length > 0, `${job} declares no steps`)
  return steps.map((step) => stringify([normalize(step)], { lineWidth: 0 }).trimEnd().split("\n")
    .map((line) => `      ${line}`).join("\n"))
}

/** The recursive per-package script runners the target graph replaced. */
const scriptRunners = (source) => [...source.matchAll(/\bpnpm (?:run [a-z][a-z:-]*|test)\b/g)].map((match) => match[0])

/** The `with:` entries of one step, which a copy may extend but not contradict. */
const withEntries = (step) => step.split("\n").filter((line) => line.startsWith("          "))

/** Whether a step invokes an action, independent of its immutable ref. */
const invokes = (step, action) => step.startsWith(`      - uses: ${action}@`)

test("publicationManifest replaces source exports without mutating the input", () => {
  const manifest = {
    name: "@smthrs/example",
    exports: {
      ".": "./src/index.ts"
    },
    publishConfig: {
      access: "public",
      provenance: true,
      exports: {
        ".": {
          types: "./dist/esm/index.d.ts",
          import: "./dist/esm/index.js",
          require: "./dist/cjs/index.js"
        }
      }
    }
  }

  assert.deepEqual(publicationManifest(manifest), {
    name: "@smthrs/example",
    exports: {
      ".": {
        types: "./dist/esm/index.d.ts",
        import: "./dist/esm/index.js",
        require: "./dist/cjs/index.js"
      }
    },
    publishConfig: {
      access: "public",
      provenance: true
    }
  })
  assert.equal(manifest.exports["."], "./src/index.ts")
  assert.ok("exports" in manifest.publishConfig)
})

test("staged VibeLang modules share their ABI and the consumer's Effect across ESM and CommonJS", async () => {
  const directory = await mkdtemp(join(tmpdir(), "smithers-vibe-abi-"))
  try {
    const require = createRequire(import.meta.url)
    const installed = require("../package.json").dependencies["vibelang-runtime"]
    const modules = join(directory, "node_modules")
    await mkdir(modules)
    await symlink(dirname(require.resolve("effect/package.json")), join(modules, "effect"), "junction")
    const source = join(directory, "source")
    const staged = join(directory, "staged")
    const dependency = { "vibelang-runtime": installed }
    const manifest = {
      name: "@smthrs/errors", type: "module", dependencies: dependency,
      publishConfig: { exports: { ".": "./dist/esm/index.js" } }
    }
    await mkdir(join(source, "dist/esm"), { recursive: true })
    await mkdir(join(source, "dist/cjs"), { recursive: true })
    await writeFile(join(source, "dist/esm/index.js"), [
      'import { $schemaErrorMatcher } from "vibelang-runtime";',
      'export { TaggedError, Effect } from "vibelang-runtime/internal";',
      'export { $schemaErrorMatcher };'
    ].join("\n"))
    await writeFile(join(source, "dist/cjs/package.json"), '{"type":"commonjs"}')
    await writeFile(join(source, "dist/cjs/index.js"), 'module.exports = require("vibelang-runtime/internal")')
    await stagePackage(source, staged, manifest)
    // A VibeLang source package may have only the compiler in development.
    const other = join(directory, "other")
    await writeFile(join(source, "dist/esm/index.js"), 'export * from "vibelang-runtime/internal"')
    await stagePackage(source, other, { ...manifest, name: "second", dependencies: {} })
    const packed = require(join(staged, "package.json"))
    assert.equal(packed.dependencies["vibelang-runtime"], undefined)
    assert.equal(packed.devDependencies["vibelang-runtime"], installed)
    assert.equal(manifest.dependencies["vibelang-runtime"], installed)
    const code = readFileSync(join(staged, "dist/vibe-core.js"), "utf8")
    assert.equal(code, readFileSync(join(other, "dist/vibe-core.js"), "utf8"))
    assert.ok(code.includes("MIT License") && code.includes("Copyright") && code.includes(installed))
    assert.ok(!code.includes(repoRoot))
    assert.ok(!code.includes(directory))
    assert.doesNotMatch(code, /(?:from |require\()["']@effect\//)
    const cjs = require(join(staged, "dist/cjs/index.js"))
    const esm = await import(pathToFileURL(join(staged, "dist/esm/index.js")).href)
    const second = await import(pathToFileURL(join(other, "dist/esm/index.js")).href)
    assert.equal(cjs.TaggedError, esm.TaggedError)
    assert.equal(cjs.$schemaErrorMatcher, esm.$schemaErrorMatcher)
    assert.equal(cjs.$schemaErrorMatcher, second.$schemaErrorMatcher)
    const user = await import("vibelang-runtime/internal")
    assert.equal(cjs.Effect.succeed, user.Effect.succeed)
    assert.equal(user.Effect.runSync(second.Effect.succeed("one Effect")), "one Effect")
    assert.equal(cjs.Effect.runSync(user.Effect.succeed(42)), 42)
    // An application can compile its own VibeLang using a separate runtime.
    // Services cross that boundary through Effect's ordinary Context keys.
    for (const [provider, reader] of [[cjs, user], [user, second]]) {
      const Service = reader.$service("@test/consumer-service")
      const instance = { id: 42 }
      const layer = provider.$provideService(Service, "Service", instance)
      const read = reader.Effect.gen(function*() { return yield* Service })
      assert.equal(provider.Effect.runSync(reader.$provideEntries(read, [layer])), instance)
    }
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test("packing refuses new VibeLang runtime surfaces, public declaration edges and unreviewed versions", async () => {
  const directory = await mkdtemp(join(tmpdir(), "smithers-vibe-unsupported-"))
  try {
    for (const [file, specifier, problem] of [
      ["dist/esm/index.js", "vibelang-runtime", /Unsupported VibeLang runtime import/],
      ["dist/esm/index.js", "vibelang-runtime/experimental", /Unsupported VibeLang runtime import/],
      ["dist/esm/index.d.ts", "vibelang-runtime/internal", /Unsupported VibeLang runtime import/],
      ["dist/vendor/index.js", "vibelang-runtime/internal", /Unsupported VibeLang runtime import/],
      ["dist/bundle/bin.js", "vibelang-runtime/internal", /Unsupported VibeLang runtime import/],
      ["bin/start.mjs", "vibelang-runtime/internal", /Unsupported VibeLang runtime import/],
      ["dist/esm/index.js", "vibelang-runtime/internal", /Expected MIT-licensed/]
    ]) {
      const source = await mkdtemp(join(directory, "input-"))
      await mkdir(dirname(join(source, file)), { recursive: true })
      await writeFile(join(source, file), `export * from "${specifier}"`)
      await assert.rejects(stagePackage(source, source + "-stage", {
        name: "fixture", dependencies: { "vibelang-runtime": "0.0.0" }, publishConfig: { exports: {} }
      }), problem)
    }
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test("packResultFilename makes pnpm's absolute pack result portable", () => {
  assert.equal(
    packResultFilename(
      { filename: "/tmp/release/smthrs-example-0.1.0.tgz" },
      "@smthrs/example"
    ),
    "smthrs-example-0.1.0.tgz"
  )
  assert.throws(
    () => packResultFilename({}, "@smthrs/example"),
    /pnpm pack returned no filename/
  )
})

test("stagePackage ships the README a package names for npm", async () => {
  const directory = await mkdtemp(join(tmpdir(), "smithers-pack-readme-"))
  try {
    const source = join(directory, "source")
    await mkdir(join(source, "scripts"), { recursive: true })
    await writeFile(join(source, "README.md"), "for the people who work on it\n")
    await writeFile(join(source, "scripts/npm-readme.md"), "for the people who run it\n")
    const exports = { "./package.json": "./package.json" }
    for (const [name, smthrs, expected] of [
      ["named", { npmReadme: "scripts/npm-readme.md" }, "for the people who run it\n"],
      ["unnamed", {}, "for the people who work on it\n"]
    ]) {
      const staged = join(directory, name)
      await stagePackage(source, staged, { name, version: "1.0.0", smthrs, publishConfig: { exports } })
      assert.equal(readFileSync(join(staged, "README.md"), "utf8"), expected)
    }
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test("packing Flows changes current install commands and preserves unrelated text and releases", async () => {
  const root = await mkdtemp(join(tmpdir(), "smithers-flows-guide-"))
  try {
    const source = join(root, "source")
    const guide = "docs/quickstart.md"
    const original = "1.0.0-rc.23"
    const pins = (version) => "@smthrs/platform-node@" + version + " @smthrs/flows@" + version
    const page = (version) => [
      "npm install " + pins(version) + " effect@" + EXPECTED_EFFECT_VERSION,
      "> `pnpm add " + pins(version) + " effect@" + EXPECTED_EFFECT_VERSION + "`",
      "Previously installed " + pins(original),
      "npm install @example/flows@" + original,
      "npm install @smthrs/flows@0.7.0",
      "npm install @smthrs/not-in-the-train@" + original,
      "npm install @smthrs/flow@" + original + "-other",
      "Learn about `@smthrs/flows@next`",
      "Install `npm install --save-dev @smthrs/testing@" + version + "`.",
      "bun add @smthrs/flows@" + version + " @smthrs/platform-bun@" + version + " effect@" + EXPECTED_EFFECT_VERSION,
      "const example = '" + pins(original) + "'",
      ""
    ].join("\n")
    await mkdir(join(source, "docs"), { recursive: true })
    for (const name of [guide, "README.md"]) await writeFile(join(source, name), page(original))
    for (const version of ["1.0.0-rc.24", "1.0.0"]) {
      const stage = join(root, version)
      await stagePackage(source, stage, { name: "@smthrs/flows", version, publishConfig: { exports: {} } })
      assert.equal(readFileSync(join(stage, guide), "utf8"), page(version))
      assert.equal(readFileSync(join(stage, "README.md"), "utf8"), page(version))
      assert.equal(readFileSync(join(source, guide), "utf8"), page(original))
    }
    for (const invalid of ["next", "^1.0.0", null]) {
      assert.throws(() => pinFlowsQuickstart(Buffer.from(page(original)), invalid), /exact candidate version/)
    }
    for (const malformed of [
      page(original).replaceAll(original, "latest"),
      page(original).replace(pins(original), pins("1.0.0-rc.17")),
      page(original).replace("npm install ", "npm install other "),
      page(original).replace("pnpm add ", "pnpm add other "),
      page(original) + page(original)
    ]) {
      assert.throws(() => pinFlowsQuickstart(Buffer.from(malformed), "1.0.0"), /matching exact|exactly one (?:npm install|pnpm add)|npm and pnpm pins must match/)
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

test("the Flows archive selects this candidate in every shipped install example", async () => {
  const root = await mkdtemp(join(tmpdir(), "smithers-flows-archive-"))
  try {
    const source = join(root, "source")
    const stage = join(root, "package")
    const workspace = join(repoRoot, "packages/smithers/flows")
    const archive = join(root, "flows.tgz")
    for (const file of ["README.md", "docs"]) {
      await cp(join(workspace, file), join(source, file), { recursive: true })
    }
    await stagePackage(source, stage, JSON.parse(readFileSync(join(workspace, "package.json"), "utf8")))
    execFileSync("tar", ["-czf", archive, "-C", root, "package"])
    const installed = []
    const files = ["README.md", ...readdirSync(join(source, "docs"), { recursive: true })
      .filter((name) => name.endsWith(".md")).map((name) => "docs/" + name)]
    for (const file of files) {
      const page = readFileSync(join(workspace, file), "utf8")
      assert.equal(readFileSync(join(source, file), "utf8"), page)
      const packed = execFileSync("tar", ["-xOf", archive, "package/" + file], { encoding: "utf8" })
      const commands = [...packed.matchAll(/(?:^|`)((?:npm install|pnpm add|bun add) [^\n`]+)/gm)]
      const specs = commands.flatMap(([, line]) => line.split(" ").filter((word) => word.startsWith("@smthrs/")))
      if (specs.length > 0) installed.push([file, specs.length])
      for (const spec of specs) assert.ok(spec.endsWith("@" + releaseVersion), file + " still requests " + spec)
      assert.deepEqual(packed.match(/\beffect@[^\s`]+/g), page.match(/\beffect@[^\s`]+/g), file)
      if (file === "docs/troubleshooting.md") assert.ok(packed.includes("`@smthrs/flows@next`"))
    }
    assert.deepEqual(installed.sort(), [
      ["README.md", 6],
      ["docs/README.md", 4],
      ["docs/concepts/how-it-works.md", 2],
      ["docs/guides/change-a-flow-and-keep-the-work.md", 2],
      ["docs/guides/discover-flows-from-a-registry.md", 1],
      ["docs/guides/run-a-child-flow-in-a-sandbox.md", 1],
      ["docs/installation.md", 7],
      ["docs/quickstart.md", 4],
      ["docs/troubleshooting.md", 2]
    ])
  } finally { await rm(root, { recursive: true, force: true }) }
})

test("the packed smithers-ci quickstart selects its own version and leaves source pins alone", async () => {
  const directory = await mkdtemp(join(tmpdir(), "smithers-ci-readme-"))
  try {
    const source = join(directory, "source")
    const filename = join(source, "scripts/npm-readme.md")
    const page = "bunx smithers-ci@1.0.0-rc.23 inventory\n`npx smithers-ci@1.0.0-rc.23`\nother@1.0.0-rc.23\n"
    const guide = [
      "npx --yes smithers-ci@1.0.0-rc.23 --commits 10 --json",
      "pnpm dlx smithers-ci@1.0.0-rc.23 inventory",
      'npm install --no-audit --no-fund --prefix "$tool" smithers-ci@1.0.0-rc.23. Back in the repo',
      '(cd "$tool" && npm install --no-audit --no-fund --prefix "$tool" smithers-ci@1.0.0-rc.23)',
      "Use `smithers-ci@1.0.0-rc.23`"
    ].join("\n")
    const unchanged = "\n@scope/smithers-ci@1.0.0-rc.23\nother-smithers-ci@1.0.0-rc.23\nHistory of `1.0.0-rc.23`\n"
    const guides = ["docs/README.md", "docs/getting-started/quickstart.md"]
    for (const [file, content] of [[filename, page], ...guides.map(name => [join(source, name), guide + unchanged])]) {
      await mkdir(dirname(file), { recursive: true })
      await writeFile(file, content)
    }
    for (const version of ["1.0.0-rc.24", "1.0.0"]) {
      const staged = join(directory, version)
      await stagePackage(source, staged, {
        name: "smithers-ci", version, smthrs: { npmReadme: "scripts/npm-readme.md" }, publishConfig: { exports: {} }
      })
      assert.equal(readFileSync(join(staged, "README.md"), "utf8"), page.replaceAll("smithers-ci@1.0.0-rc.23", "smithers-ci@" + version))
      assert.equal(readFileSync(filename, "utf8"), page)
      for (const name of guides) {
        assert.equal(readFileSync(join(staged, name), "utf8"), guide.replaceAll("smithers-ci@1.0.0-rc.23", "smithers-ci@" + version) + unchanged)
        assert.equal(readFileSync(join(source, name), "utf8"), guide + unchanged)
      }
    }
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test("publicationManifest rejects a package without publication exports", () => {
  assert.throws(
    () => publicationManifest({ name: "@smthrs/example", publishConfig: { access: "public" } }),
    /publishConfig\.exports/
  )
})

test("workspaces covers every non-private engine and agent package under packages/", () => {
  // Recomputed here rather than imported, so a change to the derivation in
  // pack-release.mjs has to agree with an independent reading of packages/.
  // The reading descends: a package nested inside the product package it
  // belongs to (`packages/smithers/flows/canonical`) publishes the same name it always
  // did, and a derivation that stopped at the first directory level would
  // quietly drop it from the release while every assertion here stayed green.
  const packagesRoot = join(repoRoot, "packages")
  const directories = (parent) =>
    readdirSync(join(packagesRoot, parent), { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name !== "node_modules")
      .flatMap((entry) => {
        const directory = parent === "" ? entry.name : `${parent}/${entry.name}`
        return existsSync(join(packagesRoot, directory, "package.json"))
          ? [directory, ...directories(directory)]
          : []
      })
  const manifests = directories("")
    .map((directory) => [
      `packages/${directory}`,
      JSON.parse(readFileSync(join(packagesRoot, directory, "package.json"), "utf8"))
    ])
  const published = manifests
    .filter(([, manifest]) => !manifest.private && releaseGroups.has(manifest.smthrs?.group))
    .map(([name]) => name)

  assert.deepEqual([...releaseGroups].sort(), ["agent", "engine", "tooling"])
  assert.deepEqual([...packedWorkspaces].sort(), published.sort())
  // The build runtime is public because the CLI requires it. Infrastructure
  // deployment and repository-local policy remain private and cannot enter
  // the tarball set by accident.
  const tooling = manifests.filter(([, manifest]) => manifest.smthrs?.group === "tooling")
  assert.ok(tooling.length > 0)
  assert.deepEqual(
    tooling.filter(([, manifest]) => manifest.private !== true).map(([, manifest]) => manifest.name).sort(),
    ["@smthrs/app-core", "@smthrs/build", "@smthrs/build-cli", "@smthrs/targets", "smithers-ci"]
  )
  assert.deepEqual(
    tooling.filter(([, manifest]) => manifest.private === true).map(([, manifest]) => manifest.name).sort(),
    [
      "@smthrs/app-state", "@smthrs/build-infra", "@smthrs/eval-agent",
      "@smthrs/repo-targets", "@smthrs/rpc"
    ]
  )
})

test("importing the release scripts reads no workspace tree", async () => {
  // Every exported helper takes a `root` or a `manifests` argument, so an
  // importer that only wants `dependencyOrder` never asked this module to look
  // at a workspace at all. While the packed order was a module-level constant,
  // importing build-release.mjs — or restore-release.mjs, or
  // check-single-effect-version.mjs — read the colocated tree and threw the
  // roster error before the importer could call anything.
  const fixture = await mkdtemp(join(tmpdir(), "smithers-pack-release-import-"))
  try {
    for (const file of ["packages/repo-targets/scripts/workspace-packages.mjs", "packages/repo-targets/scripts/workspace-root.mjs", "packages/smithers/build/build-cli/scripts/build-observe.mjs", "packages/smithers/build/build-cli/src/internal/RecordedCalls.ts", ".smithers/flows/package.json", ...["pack-release.mjs", "private-vibe-runtime.mjs", "published-packages.mjs", "publish-release.mjs", "packed-export-targets.mjs", "build-release.mjs", "release-native-helpers.mjs"].map((name) => `.smithers/flows/release/${name}`)]) {
      await mkdir(dirname(join(fixture, file)), { recursive: true })
      await cp(join(repoRoot, file), join(fixture, file))
    }
    // The membership reader imports the pinned `yaml` and `tinyglobby`.
    await symlink(join(repoRoot, "node_modules"), join(fixture, "node_modules"), "dir")
    // A workspace whose only member is a valid engine package: a roster the
    // release check rejects, so an eager read cannot pass unnoticed.
    await writeFile(join(fixture, "pnpm-workspace.yaml"), "packages:\n  - \"packages/*\"\n")
    await mkdir(join(fixture, "packages/kernel"), { recursive: true })
    await writeFile(
      join(fixture, "packages/kernel/package.json"),
      JSON.stringify({ name: "@smthrs/kernel", version: "1.0.0", smthrs: { group: "engine" } })
    )

    const module = await import(pathToFileURL(join(fixture, ".smithers/flows/release/build-release.mjs")).href)
    assert.equal(typeof module.buildRelease, "function")

    // The check did not move, it only stopped running at import.
    assert.throws(() => workspaces(fixture), /does not match publishedPackages/)
  } finally {
    await rm(fixture, { recursive: true, force: true })
  }
})

test("the packed set matches all 54 names in the release roster", () => {
  // `publishedPackages` is the release decision; group membership is
  // only how it is enforced. Restating the roster here means a package that
  // joins or leaves the release has to change both files in one diff.
  const manifests = readWorkspaceManifests()
  const packed = packedWorkspaces.map((directory) => manifests.get(directory).name)

  assert.equal(publishedPackages.length, 54)
  assert.deepEqual([...packed].sort(), [...publishedPackages].sort())
  assert.ok(publishedPackages.includes("smthrs"), "the unscoped deprecation notice publishes with the CLI")
})

test("every packed manifest carries the candidate version and the safe default dist-tag", () => {
  // A prerelease published to `latest` would upgrade every `smthrs`-adjacent
  // install that tracks the tag, so the tag is pinned per manifest as well as
  // on the publish command (the release runbook in Smithers-Ops).
  const manifests = readWorkspaceManifests()
  for (const directory of packedWorkspaces) {
    const manifest = manifests.get(directory)
    assert.equal(manifest.version, releaseVersion, `${manifest.name} version`)
    assert.equal(manifest.publishConfig.tag, "next", `${manifest.name} publishConfig.tag`)
    assert.equal(manifest.publishConfig.access, "public", `${manifest.name} publishConfig.access`)
    assert.equal(manifest.publishConfig.provenance, true, `${manifest.name} publishConfig.provenance`)
  }
})

test("pack-release lists workspace directories and package names in publication order", () => {
  const list = execFileSync(process.execPath, [".smithers/flows/release/pack-release.mjs", "--list"], {
    cwd: repoRoot,
    encoding: "utf8"
  })
  const names = execFileSync(process.execPath, [".smithers/flows/release/pack-release.mjs", "--names"], {
    cwd: repoRoot,
    encoding: "utf8"
  })
  const manifests = readWorkspaceManifests()

  assert.deepEqual(list.trim().split("\n"), packedWorkspaces)
  assert.deepEqual(names.trim().split("\n"), packedWorkspaces.map((directory) => manifests.get(directory).name))
})

test("pack-release order is a topological order of the workspace dependency graph", () => {
  const dependencies = workspaceDependencies(readWorkspaceManifests())
  const position = new Map(packedWorkspaces.map((name, index) => [name, index]))
  const unordered = []
  for (const [workspace, edges] of dependencies) {
    for (const edge of edges) {
      if (position.get(edge) > position.get(workspace)) unordered.push(`${workspace} -> ${edge}`)
    }
  }

  assert.deepEqual(unordered, [])
})

test("npm installs first-party optional dependencies, so each must publish before its consumer", () => {
  const manifests = readWorkspaceManifests()
  const ordered = packedWorkspaces.map((directory) => manifests.get(directory).name)
  for (const manifest of manifests.values()) {
    for (const dependency of Object.keys(manifest.optionalDependencies ?? {})) {
      const position = ordered.indexOf(dependency)
      if (position !== -1) assert.ok(position < ordered.indexOf(manifest.name), manifest.name + " installs " + dependency)
    }
  }
})

test("an installed optional dependency orders the release even when also named as an optional peer", () => {
  const manifests = new Map([
    ["consumer", {
      name: "consumer",
      optionalDependencies: { installed: "1" },
      peerDependencies: { installed: "*", external: "*" },
      peerDependenciesMeta: { installed: { optional: true }, external: { optional: true } }
    }],
    ["installed", { name: "installed" }],
    ["external", { name: "external" }]
  ])
  assert.deepEqual([...workspaceDependencies(manifests).get("consumer")], ["installed"])
})

test("release.yml plans every packed package in promotion order, with smthrs last", () => {
  const release = workflow("release.yml")

  // The plan and the publisher share the candidate roster and tag policy.
  assert.match(release, /publish-release\.mjs --check-names "\$PACK_DIR"/)
  const manifests = readWorkspaceManifests()
  const packages = workspaces().map((directory) => {
    const { name, version } = manifests.get(directory)
    return { name, version, filename: name.replace("/", "-") + ".tgz" }
  })
  const tag = "v" + packages[0].version
  const lines = publishPlan({ source: { tag }, packages }, tag).trim().split("\n")
  const order = [...packages.filter(({ name }) => name !== "smthrs"), packages.find(({ name }) => name === "smthrs")]
  const channel = releaseVersion.includes("-") ? "next" : "latest"
  assert.deepEqual(lines, order.map(({ name, version, filename }) => `${name}@${version} ${filename} -> ${channel}`))
  assert.deepEqual([...release.matchAll(/@smthrs\/[\w-]+/g)].map((match) => match[0]), [])
})

test("release.yml's publish job names every step once", () => {
  // release-rehearsal.test.mjs looks steps up by name and the rehearsal
  // driver selects them by `--only` and `--skip` fragments, so a duplicated
  // name is an ambiguous step, not a second gate.
  const names = jobSteps(workflow("release.yml"), "publish")
    .map((step) => /^ {6}- name: (.+)$/m.exec(step)?.[1])
    .filter((name) => name !== undefined)
  const duplicated = names.filter((name, index) => names.indexOf(name) !== index)
  assert.ok(names.length > 30, `${names.length} named steps is too few to be the publish job`)
  assert.deepEqual(duplicated, [])
})

test("release tests use the filesystem helper visible inside the sandbox", () => {
  const steps = parse(workflow("release.yml")).jobs.publish.steps
  const assignments = steps.filter((step) => step.run?.includes("SMITHERS_WORKSPACE_JJ_EXPORT_BINARY"))
  const setup = assignments.at(-1)?.run ?? ""
  const install = setup.indexOf(
    'install -m 0755 "$RUNNER_TEMP/smithers-native/smithers-jj-export" /usr/local/bin/smithers-jj-export'
  )
  const select = setup.indexOf(
    `echo 'SMITHERS_WORKSPACE_JJ_EXPORT_BINARY=/usr/local/bin/smithers-jj-export' >> "$GITHUB_ENV"`
  )
  assert.ok(install >= 0 && select > install, "select the installed helper after copying it")
})

test("every toolchain step in ci.yml's required test job also runs in release.yml", () => {
  // release-gates.test.mjs proves the release runs every CI gate. This proves
  // the release gives them the same machine. ci.yml installs ripgrep, bubblewrap,
  // Go, Foundry, and the containerd image store from the `CiToolchain.Needs`
  // declaration in the root PACKAGE.ts; release.yml is hand-written and copies
  // the rendered steps. Comparing the rendered text is what keeps a toolchain
  // bump a one-line copy: the generator moves ci.yml, and this fails until
  // release.yml carries the same bytes.
  const ciSteps = jobSteps(workflow("ci.yml"), "test")
  const releaseSource = workflow("release.yml")
  // A prerelease runs the publish job as a candidate lane and a gates lane
  // (the comment on release.yml's publish job). Three copied steps therefore
  // carry one extra key that keeps workflow validation and database/browser
  // setup out of the candidate lane. The key is dropped before the comparison and its carriers are
  // pinned after it, so the copies stay the same bytes otherwise and another
  // step cannot leave the candidate lane unnoticed.
  const laneCondition = "matrix.lane != 'candidate'"
  const publishSteps = parse(releaseSource).jobs.publish.steps
  assert.deepEqual(
    publishSteps.filter((step) => step.if?.startsWith(laneCondition)).map((step) => step.name),
    ["Validate GitHub Actions workflows", "Install PostgreSQL", "Install Playwright browsers"]
  )
  const releaseSteps = jobSteps(releaseSource, "publish", (step) =>
    step.if?.startsWith(laneCondition) ? Object.fromEntries(Object.entries(step).filter(([key]) => key !== "if")) : step)
  const declared = new Set(releaseSteps)

  // Two steps the release deliberately extends rather than copies: it checks
  // out the full history the changelog gate reads, and it points npm at the
  // registry it publishes to. Release also proves its Node 26.15.1 support floor;
  // the smoke step checks the actual version before it packs.
  // Their settings and action pins are checked below.
  const extended = ["actions/checkout", "actions/setup-node"]
  const toolchain = ciSteps.filter((step) => !/(?:smithers-build|smthrs)/.test(step))
  const missing = toolchain
    .filter((step) => !extended.some((action) => invokes(step, action)))
    .filter((step) => !declared.has(step))

  assert.ok(toolchain.length > 5, `${toolchain.length} steps is too few to be the CI toolchain`)
  assert.deepEqual(missing, [], "these ci.yml toolchain steps are missing from release.yml")

  for (const action of extended) {
    const source = toolchain.find((step) => invokes(step, action))
    const copy = releaseSteps.find((step) => invokes(step, action))
    assert.ok(source !== undefined, `ci.yml has no ${action} step`)
    assert.ok(copy !== undefined, `release.yml has no ${action} step`)
    assert.equal(
      source.split("\n")[0],
      copy.split("\n")[0],
      `release.yml's ${action} step uses a different action pin`
    )
    const sourceEntries = withEntries(source)
    const copiedEntries = withEntries(copy)
    const floorSubstitution = "          node-version-file: .node-version"
    if (action === "actions/setup-node") {
      assert.ok(sourceEntries.includes(floorSubstitution), "CI selects the repository's Node version file")
      assert.ok(copiedEntries.includes("          node-version: 26.15.1"), "release proves its Node support floor")
    }
    assert.deepEqual(
      sourceEntries.filter((entry) => !(action === "actions/setup-node" && entry === floorSubstitution)
        && !copiedEntries.includes(entry)),
      [],
      `release.yml's ${action} step drops a toolchain setting ci.yml declares`
    )
  }
})

test("release.yml drives the target graph, never a recursive package script", () => {
  // `pnpm test` and its siblings run each package's own script, which needs
  // none of the toolchain the graph's targets declare. That is the shape of
  // the drift the two cases above exist to catch, stated once more as a ban.
  assert.deepEqual(scriptRunners(workflow("release.yml")), [])
  assert.deepEqual(scriptRunners(workflow("ci.yml")), [])
})

test("dependencyOrder is a topological order with an alphabetical tiebreak", () => {
  assert.deepEqual(
    dependencyOrder(new Map([["z", new Set()], ["a", new Set(["z"])], ["m", new Set()]])),
    ["m", "z", "a"]
  )
})

test("dependencyOrder rejects equal package basenames before staging can merge their files", () => {
  const directories = ["packages/z/core", "packages/a/core", "packages/z/alpha"]
  for (const order of [directories, [...directories].reverse()]) {
    assert.throws(
      () => dependencyOrder(new Map(order.map((directory) => [directory, new Set()]))),
      /duplicate workspace package basename core: packages\/[az]\/core and packages\/[az]\/core/
    )
  }
  assert.throws(() => dependencyOrder(new Map([
    ["packages/a/core", new Set(["packages/z/core"])],
    ["packages/z/core", new Set()]
  ])), /duplicate workspace package basename core/)
})

test("dependencyOrder rejects cycles", () => {
  assert.throws(
    () => dependencyOrder(
      new Map([
        ["b", new Set(["c"])],
        ["c", new Set(["b"])],
        ["a", new Set(["b", "c"])],
        ["d", new Set()]
      ])
    ),
    /cyclic workspace dependencies/
  )
})

/**
 * Whether an npm `files` entry packs one path. A bare directory packs
 * everything under it; `**` crosses directory boundaries and `*` does not.
 */
const packsPath = (pattern, path) => {
  if (!pattern.includes("*")) return pattern === path || path.startsWith(`${pattern}/`)
  const source = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*\//g, "\u0000")
    .replace(/\*\*/g, "\u0001")
    .replace(/\*/g, "[^/]*")
    .replace(/\u0000/g, "(?:.*/)?")
    .replace(/\u0001/g, ".*")
  return new RegExp(`^${source}$`).test(path)
}

test("every published manifest packs the module-type marker its build writes", () => {
  // scripts/build.mjs writes `{"type":"commonjs"}` to dist/cjs/package.json so
  // Node reads the CJS output as CommonJS inside a "type": "module" package. A
  // `files` array whose globs miss that path drops the marker from the tarball
  // while every other package ships it, which is how `smthrs` shipped without
  // it. `dist/**/*` packs it and `dist/**/*.js` does not, so the claim is
  // checked against the path, not against one spelling of the glob.
  const manifests = readWorkspaceManifests()
  const missing = packedWorkspaces.filter((directory) =>
    !(manifests.get(directory).files ?? []).some((pattern) => packsPath(pattern, "dist/cjs/package.json"))
  )

  assert.deepEqual(missing, [], "these manifests do not pack dist/cjs/package.json")
})

test("packsPath reads npm files globs the way npm packs them", () => {
  assert.equal(packsPath("dist/**/*", "dist/cjs/package.json"), true)
  assert.equal(packsPath("dist/**/package.json", "dist/cjs/package.json"), true)
  assert.equal(packsPath("dist/**/*.js", "dist/cjs/package.json"), false)
  assert.equal(packsPath("dist/*", "dist/cjs/package.json"), false)
  assert.equal(packsPath("dist", "dist/cjs/package.json"), true)
  assert.equal(packsPath("src/**/*.sql", "src/migrations/0001_memory.sql"), true)
  assert.equal(packsPath("src/**/*.ts", "src/migrations/0001_memory.sql"), false)
})


test("every published library and executable takes Effect as the one ranged peer", () => {
  const manifests = readWorkspaceManifests()
  const published = packedWorkspaces.map((directory) => manifests.get(directory))
  const peers = new Set(published.filter((manifest) => manifest.bin === undefined || manifest.name === "@smthrs/testing").map((manifest) => manifest.peerDependencies?.effect).filter((range) => range !== undefined))
  assert.deepEqual([...peers], [SUPPORTED_EFFECT_RANGE], "one supported Effect range across the published libraries")
  // `@smthrs/testing` is a library a consumer installs beside its own Effect;
  // its `smthrs-model-server` bin runs inside that install, so it takes the
  // ranged library peer like any other library.
  const library = (manifest) => manifest.bin === undefined || manifest.name === "@smthrs/testing"
  const installed = published.filter((manifest) => !library(manifest) && manifest.peerDependencies?.effect !== undefined)
  assert.deepEqual(
    installed.map((manifest) => [manifest.name, manifest.peerDependencies.effect, manifest.dependencies?.effect]).sort(),
    ["@smthrs/build-cli", "@smthrs/cli", "@smthrs/migrate", "smithers-ci"].map((name) => [name, SUPPORTED_EFFECT_RANGE, undefined]),
    "executables take the same ranged peer and never a nested Effect runtime"
  )
  const misplaced = published
    .filter((manifest) => manifest.bin === undefined && manifest.dependencies?.effect !== undefined)
    .map((manifest) => manifest.name)
  assert.deepEqual(misplaced, [], "library packages must not install a private Effect runtime")
})

test("published adapters remain optional while executable SQL and Bun host prerequisites are required", () => {
  const byName = new Map([...readWorkspaceManifests().values()].map((manifest) => [manifest.name, publicationManifest(manifest)]))
  const optional = {
    // Bun opens its store through the bundled bun:sqlite client, so the
    // package names no Bun SQL adapter (#4506).
    "@smthrs/database": { "@effect/sql-sqlite-node": EXPECTED_EFFECT_VERSION, "@effect/sql-pg": EXPECTED_EFFECT_VERSION },
    "@smthrs/kernel": { "@effect/vitest": EXPECTED_EFFECT_VERSION },
    "@smthrs/testing": { "@effect/vitest": EXPECTED_EFFECT_VERSION },
    // The CLI loads its Bun control host only under Bun.
    "@smthrs/cli": { "@smthrs/platform-bun": releaseVersion },
    "@smthrs/observability": {
      "@opentelemetry/exporter-logs-otlp-http": "0.222.0", "@opentelemetry/exporter-metrics-otlp-http": "0.222.0",
      "@opentelemetry/exporter-trace-otlp-http": "0.222.0", "@opentelemetry/sdk-trace-base": "2.12.0",
      "@opentelemetry/sdk-trace-node": "2.12.0", "@opentelemetry/sdk-trace-web": "2.12.0"
    }
  }
  const peerRanges = {
    // An optional Effect adapter peer states no version
    // (optionalAdapterPeerProblems in
    // packages/repo-targets/contracts/check-single-effect-version.mjs): a caret
    // refused a pinned application under npm --strict-peer-deps, and an exact
    // version refused an application on a later Effect under pnpm (#4238).
    "@effect/sql-sqlite-node": undefined,
    "@effect/sql-pg": undefined,
    "@effect/vitest": undefined,
    "@opentelemetry/exporter-logs-otlp-http": ">=0.222.0 <0.300.0",
    "@opentelemetry/exporter-metrics-otlp-http": ">=0.222.0 <0.300.0",
    "@opentelemetry/exporter-trace-otlp-http": ">=0.222.0 <0.300.0",
    "@opentelemetry/sdk-trace-base": ">=2.11.0 <3.0.0",
    "@opentelemetry/sdk-trace-node": ">=2.11.0 <3.0.0",
    "@opentelemetry/sdk-trace-web": ">=2.11.0 <3.0.0"
  }
  for (const [name, peers] of Object.entries(optional)) {
    const manifest = byName.get(name)
    for (const [peer, version] of Object.entries(peers)) {
      assert.equal(manifest.dependencies?.[peer], undefined, name + " must not force " + peer)
      const expectedPeer = peer in peerRanges ? peerRanges[peer] : version
      assert.equal(manifest.peerDependencies[peer], expectedPeer, name + " " + peer)
      assert.deepEqual(manifest.peerDependenciesMeta[peer], { optional: true })
      assert.equal(manifest.devDependencies[peer], version)
    }
  }
  // NodeRuntime in @smthrs/platform-node is the published quickstart, so the
  // engine barrel and the SQLite driver install with it rather than waiting on
  // an optional peer (#3838). The barrel itself names no platform.
  // The driver is the tested release exactly: it peers `effect` from its own
  // version up, so it is valid with any Effect the application picks in range,
  // and a caret here would install a driver newer than that Effect (#2398).
  for (const [dependency, version] of [["@smthrs/flows", releaseVersion], ["@effect/sql-sqlite-node", EXPECTED_EFFECT_VERSION]]) {
    const node = byName.get("@smthrs/platform-node")
    assert.equal(node.dependencies[dependency], version, "@smthrs/platform-node must install " + dependency)
    assert.equal(node.peerDependencies[dependency], undefined)
    assert.equal(node.peerDependenciesMeta?.[dependency], undefined)
  }
  for (const dependency of ["@smthrs/platform-node", "@smthrs/platform-bun", "@effect/sql-sqlite-node"]) {
    const flows = byName.get("@smthrs/flows")
    assert.equal(flows.dependencies[dependency], undefined, "@smthrs/flows must not install " + dependency)
    assert.equal(flows.peerDependencies[dependency], undefined)
  }
  for (const [name, peer, version] of [["@smthrs/platform-bun", "@smthrs/platform-node", releaseVersion]]) {
    assert.equal(byName.get(name).peerDependencies[peer], version)
    assert.notEqual(byName.get(name).peerDependenciesMeta?.[peer]?.optional, true)
  }
  // The CLI's declarations and both supported backends require their SQL
  // drivers. Its exact peers name the drivers it installs for itself.
  for (const [name, adapter] of [["@smthrs/cli", "@effect/sql-sqlite-node"], ["@smthrs/cli", "@effect/sql-pg"], ["@smthrs/observability", "@effect/opentelemetry"]]) {
    assert.equal(byName.get(name).dependencies[adapter], EXPECTED_EFFECT_VERSION, name + " must install " + adapter)
    assert.equal(byName.get(name).peerDependencies?.[adapter], name === "@smthrs/cli" ? EXPECTED_EFFECT_VERSION : undefined)
    assert.equal(byName.get(name).peerDependenciesMeta?.[adapter], undefined)
  }
  assert.equal(byName.get("@smthrs/observability").dependencies["@opentelemetry/sdk-logs"], "0.222.0")
  assert.equal(byName.get("@smthrs/observability").dependencies["@opentelemetry/sdk-metrics"], "2.11.0")
  assert.equal(byName.get("@smthrs/agent").dependencies["@smthrs/platform-browser"], undefined)
})

test("runtime evaluation owns scorers while testing delegates to the same pure grading package", () => {
  const manifests = readWorkspaceManifests()
  const evals = manifests.get("packages/smithers/agent/evals")
  const testing = manifests.get("packages/testing")
  assert.equal(evals.dependencies["@smthrs/testing"], undefined)
  assert.equal(evals.dependencies["@smthrs/scorers"], releaseVersion)
  assert.equal(testing.dependencies["@smthrs/scorers"], releaseVersion)
})

test("the Effect checker takes the range in a published library's peers and the tested release in every other field", () => {
  const pin = EXPECTED_EFFECT_VERSION
  const range = SUPPORTED_EFFECT_RANGE
  const library = { peerDependencies: { effect: range } }
  const off = [UNSUPPORTED_EFFECT_VERSION, "^" + UNSUPPORTED_EFFECT_VERSION, "~" + pin, "4.0.3", "4.0.4", "^4.0.0", "*"]
  assert.equal(range, "^" + pin)
  for (const name of ["effect", "@effect/platform-node", "@effect/sql-sqlite-node", "@effect/sql-pg", "@effect/new-adapter"]) {
    const only = (records, section) =>
      records.filter((record) => record.name === name && record.source === `fixture (${section})`)
    for (const section of ["dependencies", "devDependencies", "optionalDependencies"]) {
      const records = (version) => only(effectDeclarations({ ...library, [section]: { [name]: version } }, "fixture"), section)
      for (const version of [...off, range]) {
        assert.equal(records(version).length, 1)
        assert.throws(() => assertEffectPins(records(version)), /Effect-family entries off the release policy/, `${section} ${name}@${version}`)
      }
      assert.doesNotThrow(() => assertEffectPins(records(pin)), `${section} ${name}@${pin}`)
    }
    const peers = (version) =>
      only(effectDeclarations({ peerDependencies: { effect: range, [name]: version } }, "fixture"), "peerDependencies")
    // The `effect` peer is the range; a versioned adapter peer is the tested release.
    const [accepted, refused] = name === "effect" ? [range, pin] : [pin, range]
    for (const version of [...off, refused]) {
      assert.equal(peers(version).length, 1)
      assert.throws(() => assertEffectPins(peers(version)), /Effect-family entries off the release policy/, `peer ${name}@${version}`)
    }
    assert.doesNotThrow(() => assertEffectPins(peers(accepted)), `peer ${name}@${accepted}`)
  }
})

test("the Effect checker reads scoped and duplicate lock entries independently of declarations", () => {
  // A lockfile resolves versions, never ranges: every entry is the tested
  // release, on a stable line as on a release candidate, and for an adapter
  // such as `@effect/sql-pg` that no list in the checker names.
  const pin = EXPECTED_EFFECT_VERSION
  const pnpm = `packages:\n  effect@${pin}:\n  '@effect/platform-node@4.0.3':\n  '@effect/sql-pg@4.0.4':\n` +
    `snapshots:\n  '@effect/platform-node@4.0.3(effect@${pin})':\n  '@effect/language-service@0.87.2':\n`
  assert.deepEqual(effectLockVersions(pnpm, "pnpm").map(({ name, version }) => [name, version]), [
    ["effect", pin], ["@effect/platform-node", "4.0.3"], ["@effect/sql-pg", "4.0.4"], ["@effect/platform-node", "4.0.3"]
  ])
  const bun = `"effect": ["effect@${pin}", ""], "@effect/platform-bun": ["@effect/platform-bun@${UNSUPPORTED_EFFECT_VERSION}", ""], ` +
    '"@effect/sql-sqlite-bun": ["@effect/sql-sqlite-bun@4.0.4", ""]'
  assert.deepEqual(effectLockVersions(bun, "bun").map(({ name, version }) => [name, version]), [
    ["effect", pin], ["@effect/platform-bun", UNSUPPORTED_EFFECT_VERSION], ["@effect/sql-sqlite-bun", "4.0.4"]
  ])
  assert.throws(() => assertEffectPins(effectLockVersions(pnpm, "pnpm")), /platform-node@4\.0\.3 must be [\s\S]*sql-pg@4\.0\.4 must be/)
  assert.throws(() => assertEffectPins(effectLockVersions(bun, "bun")), /platform-bun@4\.0\.0-rc\.\d+ must be [\s\S]*sql-sqlite-bun@4\.0\.4 must be/)
  assert.doesNotThrow(() => assertEffectPins(effectLockVersions(`packages:\n  effect@${pin}:\n  '@effect/sql-pg@${pin}':\n`, "pnpm")))
})

test("installed package checks reject missing, malformed and same-version private Effect copies", async () => {
  const root = await mkdtemp(join(tmpdir(), "smithers-k-effect-resolution-"))
  try {
    await writeFile(join(root, "package.json"), "{}")
    const directory = "library"
    const library = { name: "@smthrs/fixture", peerDependencies: { effect: SUPPORTED_EFFECT_RANGE } }
    await mkdir(join(root, directory), { recursive: true })
    await writeFile(join(root, directory, "package.json"), JSON.stringify(library))
    const manifests = new Map([[directory, library]])
    assert.throws(() => installedEffectResolutions(root, manifests), /Cannot find module/)
    await mkdir(join(root, "node_modules/effect"), { recursive: true })
    await writeFile(join(root, "node_modules/effect/package.json"), JSON.stringify({ name: "effect", version: EXPECTED_EFFECT_VERSION }))
    assert.equal(installedEffectResolutions(root, manifests).length, 1)
    // The workspace installs the tested release, whatever range a peer accepts.
    assert.doesNotThrow(() => assertEffectPins(installedEffectResolutions(root, manifests)))
    // Each installation has its own importer. Node caches prior resolutions,
    // so changing a previously resolved directory would test that cache.
    await mkdir(join(root, "duplicate/node_modules/effect"), { recursive: true })
    await writeFile(join(root, "duplicate/package.json"), JSON.stringify(library))
    await writeFile(join(root, "duplicate/node_modules/effect/package.json"), JSON.stringify({ name: "effect", version: EXPECTED_EFFECT_VERSION }))
    assert.throws(() => installedEffectResolutions(root, new Map([["duplicate", library]])), /different physical Effect instance/)
    await mkdir(join(root, "malformed/node_modules/effect"), { recursive: true })
    await writeFile(join(root, "malformed/package.json"), JSON.stringify(library))
    await writeFile(join(root, "malformed/node_modules/effect/package.json"), "{ invalid")
    assert.throws(() => installedEffectResolutions(root, new Map([["malformed", library]])))
  } finally { await rm(root, { recursive: true, force: true }) }
})

test("every published package packs the markdown inside the source tree it ships", () => {
  // The `@smthrs/memory` rule stated once for every package instead of once per
  // file: a package that ships `src/**/*.ts` ships its source as the thing a
  // reader reads, so the prose filed beside that source belongs in the same
  // tarball. `packages/smithers/flows/keys/src/README.md` is the file that named the gap.
  const manifests = readWorkspaceManifests()
  const unpacked = []
  for (const directory of packedWorkspaces) {
    const source = join(repoRoot, directory, "src")
    if (!existsSync(source)) continue
    const files = manifests.get(directory).files ?? []
    for (const entry of readdirSync(source, { recursive: true })) {
      const relative = `src/${String(entry).split(sep).join("/")}`
      if (!relative.endsWith(".md")) continue
      if (!files.some((pattern) => packsPath(pattern, relative))) unpacked.push(`${directory}/${relative}`)
    }
  }

  assert.deepEqual(unpacked, [], "these markdown files sit in a packed source tree and no files glob packs them")
})

test("every published package packs the VibeLang sources beside the TypeScript it ships", () => {
  // A package's declaration maps and source maps name its src files, and a
  // package that ships `src/**/*.ts` ships its source as the thing a reader
  // reads, so a `.vibe` module there belongs in the same tarball.
  const manifests = readWorkspaceManifests()
  const unpacked = []
  for (const directory of packedWorkspaces) {
    const source = join(repoRoot, directory, "src")
    if (!existsSync(source)) continue
    const files = manifests.get(directory).files ?? []
    if (!files.some((pattern) => packsPath(pattern, "src/index.ts"))) continue
    for (const entry of readdirSync(source, { recursive: true })) {
      const relative = `src/${String(entry).split(sep).join("/")}`
      if (!relative.endsWith(".vibe")) continue
      if (!files.some((pattern) => packsPath(pattern, relative))) unpacked.push(`${directory}/${relative}`)
    }
  }

  assert.deepEqual(unpacked, [], "these VibeLang modules sit in a packed source tree and no files glob packs them")
})

test("the CLI install line uses the published package", () => {
  const source = readFileSync(join(repoRoot, "README.md"), "utf8")
  const project = JSON.parse(readFileSync(join(repoRoot, "apps/site/src/data/project.json"), "utf8"))
  assert.equal(project.install.cli, "npm install -g @smthrs/cli@" + publicInstallVersion())
  assert.ok(source.split("\n").includes(project.install.cli))
  assert.doesNotMatch(source, /source checkout|unpublished/)
  assert.doesNotMatch(source, /\boverrides\b/, "README must not require dependency overrides")
})

test("an export with no require condition is the only thing that exempts a module from the CommonJS check", () => {
  const manifest = {
    publishConfig: {
      exports: {
        "./package.json": "./package.json",
        ".": { types: "./dist/esm/index.d.ts", import: "./dist/esm/index.js", require: "./dist/cjs/index.js" },
        "./Vitest": { types: "./dist/esm/Vitest.d.ts", import: "./dist/esm/Vitest.js" },
        "./*": { types: "./dist/esm/*.d.ts", import: "./dist/esm/*.js" },
        "./internal/*": null
      }
    }
  }
  assert.deepEqual([...esmOnlyModules(manifest)], ["Vitest"])
  assert.deepEqual([...esmOnlyModules({})], [])
  assert.deepEqual([...esmOnlyModules({ publishConfig: { exports: { ".": "./dist/esm/index.js" } } })], [])
})

test("every ESM-only export in the workspace names one concrete module its build program can skip", () => {
  for (const [directory, manifest] of readWorkspaceManifests()) {
    for (const [subpath, conditions] of Object.entries(manifest.publishConfig?.exports ?? {})) {
      if (typeof conditions !== "object" || conditions === null || "require" in conditions) continue
      if (typeof conditions.import !== "string") continue
      assert.equal(
        conditions.import.includes("*"),
        false,
        `${directory} publishes ${subpath} without a require condition through a pattern; the CommonJS check cannot exempt a pattern`
      )
      assert.equal(
        esmOnlyModules(manifest).has(conditions.import.replace(/^\.\/dist\/esm\//, "").replace(/\.js$/, "")),
        true,
        `${directory} publishes ${subpath} import-only but the pack script does not recognise it as ESM-only`
      )
    }
  }
})

test("defaultBindings reports the default import and export sites and nothing spelled inside a string or comment", () => {
  const source = [
    "/**",
    " * import skeleton from \"./Skeleton.ts\"",
    " * export default skeleton",
    " */",
    "import * as Layer from \"effect/Layer\"",
    "import React from \"react\"",
    "import type Shape from \"./Shape.ts\"",
    "import initial from \"./migrations/0001_initial.ts\"",
    "import lineage, { later } from \"../migrations/0002_lineage.ts\"",
    "// import commented from \"./Commented.ts\"",
    "import catalog from \"./catalog.json\" with { type: \"json\" }",
    "const fence = \"```ts\"",
    "export const template = `\"use server\"",
    "",
    "export default Flow.make({ name: ${JSON.stringify(\"x\")} })",
    "`",
    "export const named = initial",
    "export default named"
  ].join("\n")

  assert.deepEqual(defaultBindings(source), [
    { line: 8, kind: "import", text: "import initial from \"./migrations/0001_initial.ts\"" },
    { line: 9, kind: "import", text: "import lineage, { later } from \"../migrations/0002_lineage.ts\"" },
    { line: 18, kind: "export", text: "export default named" }
  ])
  assert.deepEqual(defaultBindings("export const set = {}\n"), [])
  // Declaration modules describe a loader binding and never emit CommonJS.
  for (const filename of ["quickjsWasm.d.ts", "module.d.vibe.ts", "module.d.css.ts"]) {
    assert.deepEqual(defaultBindings("export default wasmModule\n", filename), [])
  }
  for (const filename of ["module.ts", "module.vibe"]) {
    assert.equal(defaultBindings("export default wasmModule\n", filename).length, 1)
  }
  // A JSON module's only binding is its default, and esbuild's CommonJS
  // `__toESM(require("./x.json"), 1).default` is that same parsed value.
  assert.deepEqual(defaultBindings("import catalog from \"./catalog.mvp.json\" with { type: \"json\" }\n"), [])
})

test("no published source module default-imports a sibling or exports a default", () => {
  // scripts/build.mjs converts every src file to CommonJS with esbuild
  // (bundle: false) inside a "type": "module" package. For `import x from
  // "./y.ts"` esbuild emits `__toESM(require("./y.js"), 1)` and reads
  // `.default`, which in Node mode is the whole exports object, not the value.
  // `initial.pipe(...)` then threw at module init in the CommonJS entries of
  // @smthrs/control, @smthrs/gateway, and @smthrs/cli while the ESM build was
  // fine, which is how the release smoke found it. The convention that keeps
  // it out is named exports only, and this walk is what holds the convention.
  //
  // The walk covers exactly the packages the RC contract publishes, and only
  // their `src`: private workspaces, tests, and docs are never read.
  const manifests = readWorkspaceManifests()
  assert.equal(manifests.size, publishedPackages.length)
  const sites = []
  let modules = 0
  let vibe = 0
  for (const directory of manifests.keys()) {
    const source = join(repoRoot, directory, "src")
    if (!existsSync(source)) continue
    for (const entry of readdirSync(source, { recursive: true })) {
      const relative = `src/${String(entry).split(sep).join("/")}`
      // A VibeLang package's CommonJS comes from the ESM vibelang emits, and
      // esbuild rewrites a default import there the same way.
      if (!relative.endsWith(".ts") && !relative.endsWith(".vibe")) continue
      const path = join(source, String(entry))
      if (!statSync(path).isFile()) continue
      modules += 1
      if (relative.endsWith(".vibe")) vibe += 1
      for (const site of defaultBindings(readFileSync(path, "utf8"), relative)) {
        sites.push(`${directory}/${relative}:${site.line}  ${site.text}`)
      }
    }
  }

  assert.ok(modules > 100, `the walk read ${modules} modules, too few to be the published set`)
  assert.ok(vibe > 0, "the walk read no VibeLang module, though @smthrs/errors publishes one")
  assert.deepEqual(
    sites,
    [],
    "these published modules default-import a relative module or declare `export default`, and esbuild's " +
      "CommonJS pass (scripts/build.mjs, bundle: false, in a \"type\": \"module\" package) rewrites such an import " +
      "to `__toESM(require(...), 1).default`, which in Node mode is the whole exports object instead of the " +
      "exported value, so the published CommonJS entry throws at module init; use a named export and a named import"
  )
})

test("the real staging and tarball retain authored template config and exclude runtime debris", async () => {
  const directory = await mkdtemp(join(tmpdir(), "smithers-pack-template-"))
  try {
    const source = join(directory, "source")
    const staged = join(directory, "staged")
    const config = join(source, "template/default/.smithers")
    await mkdir(config, { recursive: true })
    const templateRoot = join(directory, "authored-template")
    await mkdir(join(templateRoot, ".smithers"), { recursive: true })
    for (const name of ["WORKSPACE.ts", "agents.ts", "sandbox.ts"]) {
      await writeFile(join(templateRoot, ".smithers", name), `export const fixture = "${name}"\n`)
    }
    await writeFile(join(templateRoot, "PACKAGE.ts"), 'export const packageFixture = true\n')
    await writeFile(join(templateRoot, "TOOLS.ts"), 'export const toolsFixture = true\n')
    await cp(templateRoot, join(source, "template/default"), { recursive: true })
    await mkdir(join(source, ".smithers"), { recursive: true })
    await writeFile(join(source, ".smithers", "state.db"), "runtime state")
    await writeFile(join(config, "credentials.json"), "fixture credential")
    await writeFile(join(config, "cache.db"), "runtime state")
    const manifest = { name: "smithers-pack-template-fixture", version: "1.0.0", files: ["template/default/**"], publishConfig: { exports: { "./package.json": "./package.json" } } }
    await writeFile(join(source, "package.json"), JSON.stringify(manifest))
    await stagePackage(source, staged, manifest)
    const packed = JSON.parse(execFileSync("pnpm", ["pack", "--json", "--config.ignore-scripts=true", "--pack-destination", directory], { cwd: staged, encoding: "utf8" }))
    const file = packed[0]?.filename ?? packed.filename
    assert.deepEqual(assertPackedExportTargets(resolve(directory, file)), { name: manifest.name, literalTargets: 1 })
    const entries = execFileSync("tar", ["-tzf", resolve(directory, file)], { encoding: "utf8" }).split("\n")
    for (const name of ["WORKSPACE.ts", "agents.ts", "sandbox.ts"]) {
      const entry = `package/template/default/.smithers/${name}`
      assert.ok(entries.includes(entry), `${entry} absent from the actual tarball`)
      assert.equal(execFileSync("tar", ["-xOf", resolve(directory, file), entry], { encoding: "utf8" }), readFileSync(join(templateRoot, ".smithers", name), "utf8"))
    }
    assert.ok(!entries.some((entry) => /(?:state\.db|cache\.db|credentials\.json)$/.test(entry)))
    // The import closure beside .smithers is retained too.
    assert.ok(entries.includes("package/template/default/PACKAGE.ts"))
    assert.ok(entries.includes("package/template/default/TOOLS.ts"))
  } finally { await rm(directory, { recursive: true, force: true }) }
})

const localSecrets = [".env", ".env.local", ".env.production", ".npmrc", ".netrc", ".pypirc", "server.pem", "signing.key", "client.p12", "client.pfx", "id_rsa", "id_ed25519"]
const authoredEnvironment = [".env.example", ".env.local.example", ".env.sample", ".env.template", "id_ed25519.pub"]

test("isLocalSecret names local credentials and admits authored environment examples", () => {
  for (const name of localSecrets) assert.equal(isLocalSecret(`package/docs/${name}`), true, name)
  for (const name of authoredEnvironment) assert.equal(isLocalSecret(`package/docs/${name}`), false, name)
  assert.equal(isLocalSecret(["docs", ".env"].join("\\")), true)
})

test("ignored local credentials under a published directory reach neither the stage nor the real tarball", async () => {
  // The platform-node manifest publishes its whole docs/ directory this way.
  const directory = await mkdtemp(join(tmpdir(), "smithers-pack-secrets-"))
  try {
    const source = join(directory, "source")
    const staged = join(directory, "staged")
    await mkdir(join(source, "docs/nested"), { recursive: true })
    await writeFile(join(source, "docs/index.md"), "# Docs\n")
    for (const name of [...localSecrets, ...authoredEnvironment]) await writeFile(join(source, "docs/nested", name), "FIXTURE_SECRET=1\n")
    const manifest = { name: "smithers-pack-secret-fixture", version: "1.0.0", files: ["docs/"], publishConfig: { exports: { "./package.json": "./package.json" } } }
    await writeFile(join(source, "package.json"), JSON.stringify(manifest))
    await stagePackage(source, staged, manifest)
    for (const name of localSecrets) assert.equal(existsSync(join(staged, "docs/nested", name)), false, name)
    const packed = JSON.parse(execFileSync("pnpm", ["pack", "--json", "--config.ignore-scripts=true", "--pack-destination", directory], { cwd: staged, encoding: "utf8" }))
    const file = resolve(directory, packed[0]?.filename ?? packed.filename)
    assert.deepEqual(assertPackedExportTargets(file), { name: manifest.name, literalTargets: 1 })
    const entries = execFileSync("tar", ["-tzf", file], { encoding: "utf8" }).trim().split("\n")
    assert.ok(entries.includes("package/docs/index.md"))
    for (const name of authoredEnvironment) assert.ok(entries.includes(`package/docs/nested/${name}`), name)
    assert.deepEqual(entries.filter((entry) => isLocalSecret(entry)), [])
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test("the final archive check refuses a tarball that carries a local credential", async () => {
  const directory = await mkdtemp(join(tmpdir(), "smithers-packed-secret-"))
  try {
    const packageRoot = join(directory, "package")
    await mkdir(join(packageRoot, "docs"), { recursive: true })
    await writeFile(join(packageRoot, "package.json"), JSON.stringify({ name: "secret-entry", exports: { "./package.json": "./package.json" } }))
    await writeFile(join(packageRoot, "docs/.env"), "FIXTURE_SECRET=1\n")
    const tarball = join(directory, "fixture.tgz")
    execFileSync("tar", ["-czf", tarball, "-C", directory, "package"])
    assert.throws(() => assertPackedExportTargets(tarball), /Local credential files package\/docs\/\.env in fixture\.tgz/)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test("an isolated publication stage resolves local workspace links before pnpm packs it", async () => {
  const directory = await mkdtemp(join(tmpdir(), "smithers-pack-workspace-"))
  try {
    const source = join(directory, "source")
    const staged = join(directory, "staged")
    await mkdir(source)
    const manifest = {
      name: "smithers-pack-workspace-fixture", version: releaseVersion,
      dependencies: { "@smthrs/plan": "workspace:*" },
      devDependencies: { "@smthrs/engine": "workspace:*" },
      peerDependencies: { "@smthrs/flow": `workspace:${releaseVersion}` },
      optionalDependencies: { "@smthrs/crypto": "workspace:*" },
      publishConfig: { exports: { "./package.json": "./package.json" } }
    }
    await writeFile(join(source, "package.json"), JSON.stringify(manifest))
    await stagePackage(source, staged, manifest)
    const packed = JSON.parse(execFileSync("pnpm", ["pack", "--json", "--config.ignore-scripts=true", "--pack-destination", directory], { cwd: staged, encoding: "utf8" }))
    const tarball = join(directory, packResultFilename(Array.isArray(packed) ? packed[0] : packed, manifest.name))
    const published = JSON.parse(execFileSync("tar", ["-xOf", tarball, "package/package.json"], { encoding: "utf8" }))
    for (const field of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
      assert.deepEqual(published[field], Object.fromEntries(Object.keys(manifest[field]).map((name) => [name, releaseVersion])))
    }
    assert.deepEqual(JSON.parse(readFileSync(join(source, "package.json"), "utf8")), manifest)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

for (const overlay of [true, false]) test(`the platform package tarball carries executable native helpers (overlay=${overlay})`, async () => {
  const publishedManifest = JSON.parse(readFileSync(join(repoRoot, "packages/smithers/flows/platform-node/package.json"), "utf8"))
  assert.ok(publishedManifest.files.includes("bin/**"))
  const directory = await mkdtemp(join(tmpdir(), "smithers-pack-native-"))
  try {
    const source = join(directory, "source")
    const staged = join(directory, "staged")
    const helpers = join(directory, "helpers")
    await mkdir(source)
    const manifest = {
      name: "@smthrs/platform-node", version: "1.0.0", files: ["bin/**"],
      publishConfig: { exports: { "./package.json": "./package.json" } }
    }
    await writeFile(join(source, "package.json"), JSON.stringify(manifest))
    const platforms = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-x64"]
    for (const platform of platforms) {
      const parent = join(helpers, platform)
      await mkdir(parent, { recursive: true })
      const binary = join(parent, platform === "win32-x64" ? "smithers-jj-export.exe" : "smithers-jj-export")
      await writeFile(binary, helperPayload(platform))
      await chmod(binary, 0o644)
    }
    if (!overlay) await cp(helpers, join(source, "bin"), { recursive: true })
    await stagePackage(source, staged, manifest, overlay ? helpers : null)
    const packed = JSON.parse(execFileSync("pnpm", ["pack", "--json", "--config.ignore-scripts=true", "--pack-destination", directory], { cwd: staged, encoding: "utf8" }))
    const file = resolve(directory, packed[0]?.filename ?? packed.filename)
    // Inspect archive headers, independently of extraction permissions and umask.
    const archive = gunzipSync(readFileSync(file))
    const modes = new Map()
    for (let offset = 0; offset < archive.length && archive[offset] !== 0;) {
      const header = archive.subarray(offset, offset + 512)
      const field = (start, end) => header.subarray(start, end).toString().replace(/\0.*$/s, "").trim()
      modes.set(field(0, 100), Number.parseInt(field(100, 108), 8))
      offset += 512 + Math.ceil(Number.parseInt(field(124, 136), 8) / 512) * 512
    }
    const entries = [...modes.keys()]
    for (const platform of platforms.filter((platform) => !platform.startsWith("win32"))) {
      assert.equal(modes.get(`package/bin/${platform}/smithers-jj-export`), 0o755, platform)
    }
    execFileSync("tar", ["-xzf", file, "-C", directory])
    for (const platform of platforms) {
      const filename = platform === "win32-x64" ? "smithers-jj-export.exe" : "smithers-jj-export"
      assert.ok(entries.includes(`package/bin/${platform}/${filename}`))
      assert.ok(statSync(join(directory, "package/bin", platform, filename)).isFile())
    }
    assert.equal(await verifyPackagedNativeHelpers(join(directory, "package"), true), true)
    const windows = join(directory, "package/bin/win32-x64/smithers-jj-export.exe")
    assert.equal(readFileSync(windows, "utf8"), "MZwindows-fixture")
    await rm(windows)
    await assert.rejects(verifyPackagedNativeHelpers(join(directory, "package"), true), { code: "ENOENT" })
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test("the actual CLI tarball carries its native export and all eight verified editor artifacts", async () => {
  const source = join(repoRoot, "packages/smithers")
  const manifest = JSON.parse(readFileSync(join(source, "package.json"), "utf8"))
  const native = JSON.parse(readFileSync(join(source, "vendor/opentui-native/manifest.json"), "utf8"))
  const directory = await mkdtemp(join(tmpdir(), "smithers-pack-tui-native-"))
  const digest = (bytes) => createHash("sha256").update(bytes).digest("hex")
  try {
    const staged = join(directory, "staged")
    // Staging and packing read the actual public package without rebuilding or
    // mutating its dist directory; normal release gates establish build freshness.
    await stagePackage(source, staged, manifest)
    const result = JSON.parse(execFileSync("pnpm", ["pack", "--json", "--config.ignore-scripts=true", "--pack-destination", directory], { cwd: staged, encoding: "utf8" }))
    const filename = packResultFilename(Array.isArray(result) ? result[0] : result, manifest.name)
    const tarball = join(directory, filename)
    const entries = new Set(execFileSync("tar", ["-tzf", tarball], { encoding: "utf8" }).trim().split("\n"))
    const packed = JSON.parse(execFileSync("tar", ["-xOf", tarball, "package/package.json"], { encoding: "utf8" }))
    assert.deepEqual(packed.exports["./tui-native"], publicationManifest(manifest).exports["./tui-native"])
    assert.equal(assertExportTargets({ name: manifest.name, exports: { "./tui-native": packed.exports["./tui-native"] } }, entries, filename), 3)
    assert.equal(Object.keys(native.targets).length, 8)
    for (const [target, artifact] of Object.entries(native.targets)) {
      const path = `package/vendor/opentui-native/${target}/${artifact.file}`
      assert.ok(entries.has(path), `${target} native artifact absent from actual CLI tarball`)
      const bytes = execFileSync("tar", ["-xOf", tarball, path], { maxBuffer: 32 * 1024 * 1024 })
      assert.equal(digest(bytes), artifact.sha256, `${target} tarball bytes differ from verified manifest`)
    }
    for (const file of ["manifest.json", "native.patch", "verify.mjs", "rebuild.mjs", "README.md"]) {
      assert.ok(entries.has(`package/vendor/opentui-native/${file}`), `${file} absent from native publication`)
    }
    execFileSync("tar", ["-xzf", tarball, "-C", directory])
    const consumer = join(directory, "consumer")
    await mkdir(join(consumer, "node_modules/@smthrs"), { recursive: true })
    await symlink(join(directory, "package"), join(consumer, "node_modules/@smthrs/cli"))
    const probe = join(consumer, "probe.mjs")
    await writeFile(probe, 'import nativePath from "@smthrs/cli/tui-native"; import {readFileSync} from "node:fs"; import {createHash} from "node:crypto"; console.log(createHash("sha256").update(readFileSync(nativePath)).digest("hex"))\n')
    const target = `${process.platform}-${process.arch}${process.platform === "linux" && process.env.OPENTUI_LIBC === "musl" ? "-musl" : ""}`
    assert.equal(execFileSync(process.execPath, [probe], { cwd: consumer, encoding: "utf8" }).trim(), native.targets[target].sha256)
  } finally { await rm(directory, { recursive: true, force: true }) }
})


/** Minimal 64-bit little-endian ELF fixture for release-native-helpers tests. */
const makeElfHelper = (machine, { dynamic = false, glibcVersions = [] } = {}) => {
  const phoff = 64
  const phentsize = 56
  const phnum = dynamic ? 1 : 0
  let cursor = phoff + phentsize * phnum
  const strParts = [Buffer.from([0])]
  const nameOffsets = []
  let strCursor = 1
  for (const version of glibcVersions) {
    nameOffsets.push(strCursor)
    const bytes = Buffer.from(`${version}\0`, "utf8")
    strParts.push(bytes)
    strCursor += bytes.length
  }
  const strtab = Buffer.concat(strParts)
  const strtabOff = cursor
  cursor += strtab.length
  // Build one Elf64_Verneed header + N Elf64_Vernaux entries
  const verneedOff = cursor
  const verneedBuf = glibcVersions.length > 0 ? Buffer.alloc(16 + 16 * glibcVersions.length) : Buffer.alloc(0)
  if (glibcVersions.length > 0) {
    verneedBuf.writeUInt16LE(1, 0) // vn_version
    verneedBuf.writeUInt16LE(glibcVersions.length, 2) // vn_cnt
    verneedBuf.writeUInt32LE(0, 4) // vn_file
    verneedBuf.writeUInt32LE(16, 8) // vn_aux
    verneedBuf.writeUInt32LE(0, 12) // vn_next
    for (let i = 0; i < glibcVersions.length; i++) {
      const base = 16 + i * 16
      verneedBuf.writeUInt32LE(nameOffsets[i], base + 8) // vna_name
      verneedBuf.writeUInt32LE(i + 1 < glibcVersions.length ? 16 : 0, base + 12) // vna_next
    }
  }
  cursor += verneedBuf.length
  const shentsize = 64
  const shnum = dynamic ? 3 : 0
  const shoff = dynamic ? cursor : 0
  const total = cursor + shentsize * shnum
  const buf = Buffer.alloc(total)
  buf.writeUInt32BE(0x7f454c46, 0)
  buf[4] = 2 // ELFCLASS64
  buf[5] = 1 // ELFDATA2LSB
  buf.writeUInt16LE(3, 16) // ET_DYN
  buf.writeUInt16LE(machine, 18)
  buf.writeBigUInt64LE(BigInt(phoff), 32)
  buf.writeBigUInt64LE(BigInt(shoff), 40)
  buf.writeUInt16LE(phentsize, 54)
  buf.writeUInt16LE(phnum, 56)
  buf.writeUInt16LE(shentsize, 58)
  buf.writeUInt16LE(shnum, 60)
  if (dynamic) {
    buf.writeUInt32LE(3, phoff) // PT_INTERP
    strtab.copy(buf, strtabOff)
    verneedBuf.copy(buf, verneedOff)
    // Section 1: SHT_STRTAB
    const sh1 = shoff + shentsize
    buf.writeUInt32LE(3, sh1 + 4)
    buf.writeBigUInt64LE(BigInt(strtabOff), sh1 + 24)
    buf.writeBigUInt64LE(BigInt(strtab.length), sh1 + 32)
    // Section 2: SHT_GNU_verneed linked to section 1
    const sh2 = shoff + shentsize * 2
    buf.writeUInt32LE(0x6ffffffe, sh2 + 4)
    buf.writeBigUInt64LE(BigInt(verneedOff), sh2 + 24)
    buf.writeBigUInt64LE(BigInt(verneedBuf.length), sh2 + 32)
    buf.writeUInt32LE(1, sh2 + 40)
  }
  return buf
}
const helperPayload = (platform) =>
  platform === "win32-x64"
    ? "MZwindows-fixture"
    : platform === "linux-x64"
    ? makeElfHelper(62)
    : platform === "linux-arm64"
    ? makeElfHelper(183)
    : `#!/bin/sh\necho ${platform}\n`

test("native smoke enforces Linux ELF architecture and glibc version floor (#5463)", async () => {
  assert.equal(maxLinuxGlibcVersion, "2.28")
  assert.equal(linuxHelperElfProblem(makeElfHelper(62), "linux-x64"), undefined)
  assert.equal(linuxHelperElfProblem(makeElfHelper(183), "linux-arm64"), undefined)
  assert.equal(linuxHelperElfProblem(makeElfHelper(62, { dynamic: true, glibcVersions: ["GLIBC_2.17", "GLIBC_2.28"] }), "linux-x64"), undefined)
  assert.match(linuxHelperElfProblem(makeElfHelper(62, { dynamic: true, glibcVersions: ["GLIBC_2.34", "GLIBC_2.39"] }), "linux-x64") ?? "", /above the GLIBC_2\.28 floor: GLIBC_2\.34, GLIBC_2\.39/)
  assert.match(linuxHelperElfProblem(makeElfHelper(183), "linux-x64") ?? "", /aarch64, not x86_64/)
  assert.match(linuxHelperElfProblem(Buffer.from("#!/bin/sh\n"), "linux-x64") ?? "", /not an ELF executable/)
})

test("native smoke refuses a non-executable POSIX helper", { skip: process.platform === "win32" }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "smithers-smoke-mode-"))
  try {
    for (const platform of ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-x64"]) {
      const parent = join(directory, "bin", platform)
      await mkdir(parent, { recursive: true })
      const binary = join(parent, platform === "win32-x64" ? "smithers-jj-export.exe" : "smithers-jj-export")
      await writeFile(binary, helperPayload(platform))
      await chmod(binary, platform === "win32-x64" ? 0o644 : 0o755)
    }
    assert.equal(await verifyPackagedNativeHelpers(directory, true), true)
    for (const platform of ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64"]) {
      const binary = join(directory, "bin", platform, "smithers-jj-export")
      await chmod(binary, 0o644)
      await assert.rejects(verifyPackagedNativeHelpers(directory, true), (error) => {
        assert.match(error.message, /not executable.*0644/)
        assert.ok(error.message.includes(binary))
        return true
      })
      await chmod(binary, 0o755)
    }
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test("native smoke distinguishes an early rehearsal from a missing or incomplete release bundle", async () => {
  const directory = await mkdtemp(join(tmpdir(), "smithers-smoke-native-"))
  try {
    assert.equal(await verifyPackagedNativeHelpers(directory), false)
    await assert.rejects(verifyPackagedNativeHelpers(directory, true), { code: "ENOENT" })
    const first = join(directory, "bin/darwin-arm64/smithers-jj-export")
    await mkdir(join(directory, "bin/darwin-arm64"), { recursive: true })
    await writeFile(first, "helper")
    await chmod(first, 0o755)
    await assert.rejects(verifyPackagedNativeHelpers(directory), { code: "ENOENT" })
    await rm(first)
    await mkdir(first)
    await assert.rejects(verifyPackagedNativeHelpers(directory), /not a regular file/)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test("packed exports traverse nested conditions and arrays while preserving null and ESM-only entries", () => {
  const manifest = { name: "fixture", exports: {
    ".": { types: "./index.d.ts", node: { import: "./index.js", require: "./index.cjs" }, default: [null, "./fallback.js"] },
    "./Vitest": { import: "./Vitest.js" },
    "./internal/*": null,
    "./space": "./directory with spaces/entry.js"
  } }
  const files = new Set(["index.d.ts", "index.js", "index.cjs", "fallback.js", "Vitest.js", "directory with spaces/entry.js"].map((path) => `package/${path}`))
  assert.equal(assertExportTargets(manifest, files), 6)
  for (const missing of files) {
    assert.throws(() => assertExportTargets(manifest, new Set([...files].filter((file) => file !== missing)), "fixture.tgz"), (error) => {
      assert.match(error.message, /fixture exports/)
      assert.ok(error.message.includes(missing.replace(/^package\//, "./")))
      assert.match(error.message, /missing or is not a regular file.*fixture\.tgz/)
      return true
    })
  }
})

test("a package that names a bundle packs it, and one that names none is not asked for one", () => {
  const files = new Set(["package/package.json", "package/dist/bundle/bin.js"])
  assert.equal(assertBundle({ name: "plain" }, files), false)
  assert.equal(assertBundle({ name: "bundled", smthrs: { bundle: "./dist/bundle/bin.js" } }, files), true)
  for (const bundle of ["./dist/bundle/absent.js", "dist/bundle/bin.js", "./dist/bundle", 42, null]) {
    assert.throws(
      () => assertBundle({ name: "bundled", smthrs: { bundle } }, files, "fixture.tgz"),
      /bundled bundle .* is missing or is not a regular file in fixture\.tgz/
    )
  }
})

test("the CLI names the one file its launcher runs, and its files globs pack it", () => {
  const source = join(repoRoot, "packages/smithers")
  const manifest = JSON.parse(readFileSync(join(source, "package.json"), "utf8"))
  assert.equal(manifest.smthrs.bundle, "./dist/bundle/bin.js")
  assert.equal(publicationManifest(manifest).smthrs.bundle, manifest.smthrs.bundle)
  assert.ok(manifest.files.some((pattern) => packsPath(pattern, manifest.smthrs.bundle.slice(2))))
  // The launcher and the file that finds the bundled packages' installed files ship beside it.
  for (const file of ["bin/smithers.mjs", "bin/bundle-origin.mjs"]) {
    assert.ok(existsSync(join(source, file)))
    assert.ok(manifest.files.some((pattern) => packsPath(pattern, file)))
  }
  assert.match(readFileSync(join(source, "bin/smithers.mjs"), "utf8"), /"\.\.\/dist\/bundle\/bin\.js"/)
  assert.match(readFileSync(join(source, "scripts/build.mjs"), "utf8"), /await buildBundle\(\)/)
})

test("packed export targets refuse unsafe paths and malformed leaves", () => {
  for (const target of ["../outside.js", "./../outside.js", "/absolute.js", "./node_modules/other.js", "./nested/../outside.js", "./nested\\outside.js", "./*.js", "./encoded%2fpath.js", "./query.js?x", "./hash.js#x", "./line\nbreak.js", "./", 42, undefined]) {
    assert.throws(() => assertExportTargets({ name: "unsafe", exports: { "./deep": { node: { import: target } } } }, new Set()), /unsafe exports\["\.\/deep"\]\["node"\]\["import"\] target/)
  }
})

test("actual pnpm tarballs reject a declared deep export omitted by files despite built files and valid root exports", async () => {
  const directory = await mkdtemp(join(tmpdir(), "smithers-packed-export-targets-"))
  try {
    const source = join(directory, "source")
    const staged = join(directory, "staged")
    await mkdir(join(source, "dist/esm/deep"), { recursive: true })
    for (const file of ["index.js", "index.d.ts", "deep/Forgotten.js"]) await writeFile(join(source, "dist/esm", file), "export {}\n")
    const manifest = { name: "smithers-missing-deep-export", version: "1.0.0", files: ["dist/esm/index.js", "dist/esm/index.d.ts"], publishConfig: { exports: {
      ".": { types: "./dist/esm/index.d.ts", import: "./dist/esm/index.js" },
      "./deep/Forgotten": { node: { import: "./dist/esm/deep/Forgotten.js" } }
    } } }
    await writeFile(join(source, "package.json"), JSON.stringify(manifest))
    await stagePackage(source, staged, manifest)
    assert.equal(existsSync(join(staged, "dist/esm/deep/Forgotten.js")), true)
    const packed = JSON.parse(execFileSync("pnpm", ["pack", "--json", "--config.ignore-scripts=true", "--pack-destination", directory], { cwd: staged, encoding: "utf8" }))
    const file = packed[0]?.filename ?? packed.filename
    assert.throws(() => assertPackedExportTargets(resolve(directory, file)), /smithers-missing-deep-export exports\["\.\/deep\/Forgotten"\]\["node"\]\["import"\] target "\.\/dist\/esm\/deep\/Forgotten\.js" is missing/)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test("a directory or symbolic link in a real tarball cannot satisfy an exported file", async () => {
  const directory = await mkdtemp(join(tmpdir(), "smithers-export-file-type-"))
  try {
    const packageRoot = join(directory, "package")
    await mkdir(join(packageRoot, "directory.js"), { recursive: true })
    await writeFile(join(packageRoot, "real.js"), "export {}\n")
    await writeFile(join(packageRoot, "file with spaces.js"), "export {}\n")
    await symlink("real.js", join(packageRoot, "link.js"))
    const tarball = join(directory, "fixture.tgz")
    await writeFile(join(packageRoot, "package.json"), JSON.stringify({ name: "space-entry", exports: { ".": "./file with spaces.js" } }))
    execFileSync("tar", ["-czf", tarball, "-C", directory, "package"])
    assert.deepEqual(assertPackedExportTargets(tarball), { name: "space-entry", literalTargets: 1 })
    for (const target of ["./directory.js", "./link.js"]) {
      await writeFile(join(packageRoot, "package.json"), JSON.stringify({ name: "wrong-entry-kind", exports: { ".": target } }))
      execFileSync("tar", ["-czf", tarball, "-C", directory, "package"])
      assert.throws(() => assertPackedExportTargets(tarball), /wrong-entry-kind exports\["\."\] target.*is missing or is not a regular file/)
    }
  } finally { await rm(directory, { recursive: true, force: true }) }
})

// Complete artifacts alone cannot establish that source edits were compiled.
const staleBuildFixture = async (body) => {
  const directory = await mkdtemp(join(tmpdir(), "smithers-pack-stale-"))
  try {
    const manifest = {
      name: "smithers-pack-stale-fixture", version: "1.0.0", type: "module",
      packageManager: "pnpm@11.25.0",
      scripts: { build: "node build.mjs" },
      publishConfig: { exports: { ".": {
        types: "./dist/esm/index.d.ts", import: "./dist/esm/index.js", require: "./dist/cjs/index.js"
      } } }
    }
    await mkdir(join(directory, "src"))
    await mkdir(join(directory, "dist/esm"), { recursive: true })
    await mkdir(join(directory, "dist/cjs"), { recursive: true })
    await writeFile(join(directory, "package.json"), JSON.stringify(manifest))
    await writeFile(join(directory, "src/index.ts"), "export const reason = 'redacted'\n")
    for (const file of ["esm/index.js", "esm/index.d.ts", "cjs/index.js"]) {
      await writeFile(join(directory, "dist", file), "export const reason = 'secret'\n")
    }
    execFileSync("pnpm", ["install", "--offline", "--ignore-scripts"], { cwd: directory, stdio: "pipe" })
    await body(directory, manifest)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

// VibeLang writes `x.d.vibe.ts` beside `x.vibe` when it compiles, and that declaration emits no JavaScript of its own.
test("the built-output check accepts the layout the real VibeLang compiler emits", async () => {
  const directory = await mkdtemp(join(tmpdir(), "smithers-pack-vibe-layout-"))
  try {
    const manifest = {
      name: "smithers-pack-vibe-fixture", version: "1.0.0", type: "module",
      publishConfig: { exports: { ".": { types: "./dist/esm/Greeting.d.ts", import: "./dist/esm/Greeting.js" } } }
    }
    await mkdir(join(directory, "src"))
    await writeFile(join(directory, "package.json"), JSON.stringify(manifest))
    await writeFile(join(directory, "src/Greeting.vibe"), "export const greeting = \"hi\"\n")
    await writeFile(join(directory, "tsconfig.json"), JSON.stringify({
      compilerOptions: { target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext", rootDir: "src", outDir: "dist/esm", declaration: true, skipLibCheck: true, types: [] },
      include: ["src/**/*"]
    }))
    const require = createRequire(join(repoRoot, "packages/errors/package.json"))
    const compiler = join(dirname(require.resolve("vibelang/package.json")), "bin/vibelang")
    execFileSync(process.execPath, [compiler, "-p", "tsconfig.json"], { cwd: directory, stdio: "pipe" })

    assert.equal(existsSync(join(directory, "src/Greeting.d.vibe.ts")), true)
    assert.equal(existsSync(join(directory, "dist/esm/Greeting.d.vibe.js")), false)
    await assertBuilt(directory, manifest, { rebuild: false })

    await rm(join(directory, "dist/esm/Greeting.js"))
    await assert.rejects(assertBuilt(directory, manifest, { rebuild: false }), /Greeting\.js/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("packing refuses unrecognized modes before writing any artifacts", () => {
  for (const args of [[], [""], ["--built"], ["unused", "--unknown"], ["unused", "--built", "extra"]]) {
    assert.throws(() => packArguments(args), /usage: node/)
  }
  assert.deepEqual(packArguments(["packs"]), { directory: "packs", rebuild: true })
  assert.deepEqual(packArguments(["packs", "--built"]), { directory: "packs", rebuild: false })
})

test("pack boundary refuses complete stale artifacts when rebuilding fails", () => staleBuildFixture(async (directory, manifest) => {
  await writeFile(join(directory, "build.mjs"), "process.exit(23)")
  await assert.rejects(assertBuilt(directory, manifest), /build failed \(exit 23\)/)
}))

test("pack boundary rebuilds complete stale artifacts from current source", () => staleBuildFixture(async (directory, manifest) => {
  await writeFile(join(directory, "build.mjs"), [
    'import assert from "node:assert/strict"',
    'import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"',
    'assert.equal(existsSync("dist"), false, "packing must clean stale output")',
    'mkdirSync("dist/esm", { recursive: true })',
    'mkdirSync("dist/cjs", { recursive: true })',
    'for (const file of ["esm/index.js", "esm/index.d.ts", "cjs/index.js"]) writeFileSync("dist/" + file, readFileSync("src/index.ts"))'
  ].join("\n"))
  await assertBuilt(directory, manifest)
  for (const file of ["esm/index.js", "esm/index.d.ts", "cjs/index.js"]) {
    assert.equal(readFileSync(join(directory, "dist", file), "utf8"), readFileSync(join(directory, "src/index.ts"), "utf8"))
  }
}))

test("graph packing validates complete outputs without rebuilding them a second time", () => staleBuildFixture(async (directory, manifest) => {
  await writeFile(join(directory, "build.mjs"), [
    'import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"',
    'appendFileSync("build-count", "built\\n")',
    'mkdirSync("dist/esm", { recursive: true })',
    'mkdirSync("dist/cjs", { recursive: true })',
    'for (const file of ["esm/index.js", "esm/index.d.ts", "cjs/index.js"]) writeFileSync("dist/" + file, readFileSync("src/index.ts"))'
  ].join("\n"))
  await assertBuilt(directory, manifest)
  await assertBuilt(directory, manifest, { rebuild: false })
  assert.equal(readFileSync(join(directory, "build-count"), "utf8"), "built\n")
  assert.equal(readFileSync(join(directory, "dist/esm/index.js"), "utf8"), readFileSync(join(directory, "src/index.ts"), "utf8"))
  await rm(join(directory, "dist/cjs/index.js"))
  await assert.rejects(assertBuilt(directory, manifest, { rebuild: false }), { code: "ENOENT" })
}))

test("pack boundary requires the ESM, declarations and CommonJS of every VibeLang module", () => staleBuildFixture(async (directory, manifest) => {
  await writeFile(join(directory, "src/Lookup.vibe"), "export function lookup(key: string): string {\n  return key\n}\n")
  const build = (outputs) => [
    'import { mkdirSync, writeFileSync } from "node:fs"',
    'mkdirSync("dist/esm", { recursive: true })',
    'mkdirSync("dist/cjs", { recursive: true })',
    `for (const file of ${JSON.stringify(outputs)}) writeFileSync("dist/" + file, "")`
  ].join("\n")
  const outputs = ["esm/index.js", "esm/index.d.ts", "cjs/index.js", "esm/Lookup.js", "esm/Lookup.d.ts", "cjs/Lookup.js"]
  for (const missing of ["esm/Lookup.js", "esm/Lookup.d.ts", "cjs/Lookup.js"]) {
    await writeFile(join(directory, "build.mjs"), build(outputs.filter((file) => file !== missing)))
    await assert.rejects(assertBuilt(directory, manifest), { code: "ENOENT", path: join(directory, "dist", missing) })
  }
  await writeFile(join(directory, "build.mjs"), build(outputs))
  await assertBuilt(directory, manifest)
}))

test("packing refuses a package whose shipped program its build did not make, rebuilt or --built", () => staleBuildFixture(async (directory, manifest) => {
  // npm packs a package whose `files` names a missing program without a word; @smthrs/build-cli without
  // smthrs-observe would then record with strace.
  const program = "native/out/linux-x64/smthrs-observe"
  manifest.publishConfig.executableFiles = [program]
  const build = (makes) => [
    'import { mkdirSync, writeFileSync } from "node:fs"',
    'mkdirSync("dist/esm", { recursive: true })',
    'mkdirSync("dist/cjs", { recursive: true })',
    'for (const file of ["esm/index.js", "esm/index.d.ts", "cjs/index.js"]) writeFileSync("dist/" + file, "")',
    ...(makes ? [`mkdirSync("native/out/linux-x64", { recursive: true })`, `writeFileSync(${JSON.stringify(program)}, "")`] : [])
  ].join("\n")
  await writeFile(join(directory, "build.mjs"), build(false))
  await assert.rejects(assertBuilt(directory, manifest), {
    message: `smithers-pack-stale-fixture ships ${program}, and its build did not make it. It is built with zig 0.17.1: ` +
      "on PATH, named by SMITHERS_ZIG, or fetched by packages/smithers/build/build-cli/scripts/build-observe.mjs, " +
      "which says why it could not."
  })
  await assert.rejects(assertBuilt(directory, manifest, { rebuild: false }), /ships native\/out\/linux-x64\/smthrs-observe, and it is not built\./)
  manifest.publishConfig.executableFiles = ["bin/tool"]
  await assert.rejects(assertBuilt(directory, manifest, { rebuild: false }), {
    message: "smithers-pack-stale-fixture ships bin/tool, and it is not built. Build the package, then pack again."
  })
  manifest.publishConfig.executableFiles = [program]
  await writeFile(join(directory, "build.mjs"), build(true))
  await assertBuilt(directory, manifest)
  await assertBuilt(directory, manifest, { rebuild: false })
}))

test("pack boundary refuses stale artifacts without a build script", () => staleBuildFixture(async (directory, manifest) => {
  delete manifest.scripts.build
  await assert.rejects(assertBuilt(directory, manifest), /release package has no build script/)
}))

const jjAvailable = (() => {
  try {
    execFileSync("jj", ["--version"], { stdio: "ignore" })
    return true
  } catch {
    return false
  }
})()

/**
 * A lane made with `jj workspace add` has `.jj` and no `.git`, so asking git
 * for HEAD failed there (or answered for an unrelated ancestor repository).
 * Its HEAD is `@-`, the same commit a colocated checkout's git HEAD names.
 */
test("the release source revision reads a jj workspace without .git as git reads the colocated checkout", { skip: !jjAvailable }, async () => {
  const base = await mkdtemp(join(tmpdir(), "smthrs-pack-revision-"))
  try {
    const colocated = join(base, "colocated")
    const lane = join(base, "lane")
    await mkdir(colocated)
    const env = { ...process.env, JJ_USER: "Release Test", JJ_EMAIL: "release@example.invalid", JJ_CONFIG: join(base, "jj-config.toml") }
    const jj = (cwd, ...args) => execFileSync("jj", args, { cwd, env, encoding: "utf8" })
    jj(colocated, "git", "init", "--colocate")
    await writeFile(join(colocated, "a.txt"), "a\n")
    jj(colocated, "commit", "-m", "one")
    jj(colocated, "--config", "git.colocate=false", "workspace", "add", "-r", "@-", lane)
    assert.equal(existsSync(join(lane, ".git")), false)

    const head = sourceRevision(colocated)
    assert.match(head.sha, /^[0-9a-f]{40}$/)
    assert.deepEqual(head, { sha: execFileSync("git", ["rev-parse", "HEAD"], { cwd: colocated, encoding: "utf8" }).trim(), dirty: false })
    assert.deepEqual(sourceRevision(lane), head)

    assert.deepEqual(sourceChanges(colocated), [])
    assert.deepEqual(sourceChanges(lane), [])
    await writeFile(join(lane, "b.txt"), "b\n")
    assert.deepEqual(sourceRevision(lane), { sha: head.sha, dirty: true })
    // The candidate records only that it is dirty; the pack log names the paths.
    assert.deepEqual(sourceChanges(lane), ["b.txt"])
    await writeFile(join(colocated, "c.txt"), "c\n")
    assert.deepEqual(sourceChanges(colocated), ["?? c.txt"])
    assert.equal(sourceRevision(colocated).dirty, true)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test("the release source revision refuses a tree with neither .git nor .jj", async () => {
  const base = await mkdtemp(join(tmpdir(), "smthrs-pack-revision-"))
  try {
    assert.throws(() => sourceRevision(base), /neither \.git nor \.jj/)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})


test("native verifier validates aliased CLI paths but remains inert on import", async () => {
  const directory = await mkdtemp(join(tmpdir(), "smithers-native-verify-"))
  try {
    const actual = join(directory, "actual")
    const alias = join(directory, "alias")
    await mkdir(actual)
    await cp(join(repoRoot, "packages/smithers/vendor/opentui-native/verify.mjs"), join(actual, "verify.mjs"))
    await writeFile(join(actual, "manifest.json"), JSON.stringify({ patchSha256: "deliberately-not-the-patch-hash", targets: {} }))
    await writeFile(join(actual, "native.patch"), "literal mismatched patch")
    await symlink(actual, alias, "junction")
    for (const path of [join(actual, "verify.mjs"), join(alias, "verify.mjs")]) {
      for (const flags of [[], ["--preserve-symlinks-main"]]) {
        const result = spawnSync(process.execPath, [...flags, path], { encoding: "utf8" })
        assert.equal(result.error, undefined)
        assert.equal(result.status, 1)
        assert.match(result.stderr, /OpenTUI native source patch does not match its manifest/)
      }
    }
    const url = pathToFileURL(join(alias, "verify.mjs")).href
    const imported = spawnSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(url)}); console.log("import-only")`], { encoding: "utf8" })
    assert.equal(imported.status, 0)
    assert.equal(imported.stdout, "import-only\n")
    assert.equal(imported.stderr, "")
    const verified = spawnSync(process.execPath, ["--input-type=module", "-e", `const {verifyNativeArtifacts} = await import(${JSON.stringify(url)}); verifyNativeArtifacts()`], { encoding: "utf8" })
    assert.equal(verified.status, 1)
    assert.match(verified.stderr, /OpenTUI native source patch does not match its manifest/)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

const distTagRequest = new URL("./dist-tag-request.mjs", import.meta.url)

/** Runs the request check the dist-tag workflow runs, as that workflow runs it. */
const requestDistTag = (name, version, tag) =>
  spawnSync(process.execPath, [distTagRequest.pathname], {
    env: { PATH: process.env.PATH, PACKAGE: name, VERSION: version, TAG: tag },
    encoding: "utf8"
  })

test("a dist-tag request may name any package a release publishes, and no other", () => {
  for (const name of ["smithers-ci", "@smthrs/cli", "smthrs"]) {
    assert.ok(publishedPackages.includes(name))
    const accepted = requestDistTag(name, "1.0.0-rc.19", "latest")
    assert.equal(accepted.status, 0, accepted.stdout + accepted.stderr)
    assert.equal(accepted.stdout, "")
  }
  for (const [name, version, tag, reason] of [
    ["smithers-orchestrator", "1.0.0", "latest", /package must be one a release publishes .*got 'smithers-orchestrator'/],
    ["@smthrs/not-published", "1.0.0", "latest", /package must be one a release publishes/],
    ["smithers-ci", "1.0", "latest", /version must be an exact version .*got '1\.0'/],
    ["smithers-ci", "1.0.0", "Latest", /tag must be a lowercase word .*got 'Latest'/]
  ]) {
    const refused = requestDistTag(name, version, tag)
    assert.equal(refused.status, 1, name)
    assert.match(refused.stdout, /^::error::/)
    assert.match(refused.stdout, reason)
  }
})

test("promotion checks cover every executable and alias in the published manifests", () => {
  const manifests = readWorkspaceManifests()
  const expected = new Map()
  for (const directory of packedWorkspaces) {
    const { name, bin } = publicationManifest(manifests.get(directory))
    if (bin !== undefined) expected.set(name, typeof bin === "string" ? [name.split("/").at(-1)] : Object.keys(bin).sort())
  }
  assert.deepEqual(cliBins, expected)
})

test("promotion checks executable permission even for a bin it must not start", { skip: process.platform === "win32" }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "dist-tag-permission-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const name = "@smthrs/migrate"
  const version = "1.0.0-rc.28"
  const root = join(directory, "node_modules", name)
  const links = join(directory, "node_modules", ".bin")
  await mkdir(root, { recursive: true })
  await mkdir(links, { recursive: true })
  await writeFile(join(root, "package.json"), JSON.stringify({ name, version, bin: { "smithers-migrate": "./cli" } }))
  const cli = join(root, "cli")
  await writeFile(cli, "#!/bin/sh\nexit 73\n")
  await symlink(cli, join(links, "smithers-migrate"))
  const check = () => checkInstalledBins(directory, name, version)
  await chmod(cli, 0o644)
  assert.throws(check, { code: "EACCES", syscall: "access" })
  await chmod(cli, 0o755)
  assert.doesNotThrow(check)
})

test("a promotion requires the exact CLI, both aliases and their own working binaries", { skip: process.platform === "win32" }, async (t) => {
  for (const [name, binaries] of [
    ["smithers-ci", ["smithers-ci"]],
    ["@smthrs/cli", ["smthrs", "smithers"]],
    ["smthrs", ["smthrs", "smithers"]]
  ]) {
    // The wrapper and the CLI expose the same names. Install each alone.
    const directory = await mkdtemp(join(tmpdir(), "dist-tag-test-"))
    t.after(() => rm(directory, { recursive: true, force: true }))
    const modules = join(directory, "node_modules")
    const links = join(modules, ".bin")
    await mkdir(links, { recursive: true })
    const root = join(modules, name)
    const version = "1.0.0-rc.28"
    const manifest = (bin) => writeFile(join(root, "package.json"), JSON.stringify({ name, version, bin }))
    const check = () => checkInstalledBins(directory, name, version)
    await mkdir(root, { recursive: true })
    await manifest(undefined)
    assert.throws(check, /does not declare/)
    await manifest(Object.fromEntries(binaries.map((binary) => [binary, "./cli"])))
    const cli = join(root, "cli")
    await writeFile(cli, '#!/bin/sh\ntest "$1" = --version && echo 1.0.0-rc.280\n', { mode: 0o755 })
    for (const binary of binaries) await symlink(cli, join(links, binary))
    assert.throws(check, /did not report/)
    await writeFile(cli, `#!/bin/sh\necho ${version}\n`)
    assert.throws(check, /did not print usage/)
    await writeFile(cli, `#!/bin/sh\nif test "$1" = --version; then echo ${version}; else echo USAGE; fi\n`)
    check()
    assert.throws(() => checkInstalledBins(directory, name, "1.0.0"), /Expected/)
    await chmod(cli, 0o644)
    assert.throws(check, /EACCES/)
    await chmod(cli, 0o755)
    const alias = join(links, binaries.at(-1))
    await rm(alias)
    assert.throws(check, /ENOENT/)
    await symlink(process.execPath, alias)
    assert.throws(check, /is not supplied by/)
  }
})

test("a delegated smthrs link must match the pinned CLI and cannot hide a broken wrapper", { skip: process.platform === "win32" }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "dist-tag-wrapper-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const modules = join(directory, "node_modules")
  const links = join(modules, ".bin")
  const version = "1.0.0-rc.28"
  const bin = { smthrs: "./cli", smithers: "./cli" }
  const wrapper = join(modules, "smthrs")
  const delegate = join(modules, "@smthrs/cli")
  for (const path of [links, wrapper, delegate]) await mkdir(path, { recursive: true })
  const pin = (range) => writeFile(join(wrapper, "package.json"), JSON.stringify({
    name: "smthrs", version, bin, dependencies: { "@smthrs/cli": range }
  }))
  const installed = (version) => writeFile(join(delegate, "package.json"), JSON.stringify({ name: "@smthrs/cli", version, bin }))
  const check = () => checkInstalledBins(directory, "smthrs", version)
  const works = `#!/bin/sh\nif test "$1" = --version; then echo ${version}; else echo USAGE; fi\n`
  const noHelp = `#!/bin/sh\necho ${version}\n`
  await pin(version)
  await installed(version)
  await writeFile(join(wrapper, "cli"), works, { mode: 0o755 })
  await writeFile(join(delegate, "cli"), works, { mode: 0o755 })
  for (const binary of Object.keys(bin)) await symlink(join(delegate, "cli"), join(links, binary))
  check()
  await writeFile(join(wrapper, "cli"), noHelp)
  assert.throws(check, /did not print usage/)
  await writeFile(join(wrapper, "cli"), works)
  await writeFile(join(delegate, "cli"), noHelp)
  assert.throws(check, /did not print usage/)
  await writeFile(join(delegate, "cli"), works)
  await installed("1.0.0-rc.27")
  assert.throws(check, /Expected @smthrs\/cli/)
  await installed(version)
  await pin("*")
  assert.throws(check, /is not supplied by/)
})

test("npm-dist-tag.yml checks a request against the release's package list before it reads the registry", () => {
  const workflow = parse(readFileSync(join(repoRoot, ".github/workflows/npm-dist-tag.yml"), "utf8"))
  const steps = workflow.jobs.move.steps
  const checkout = steps.findIndex((step) => step.uses?.startsWith("actions/checkout@"))
  const check = steps.findIndex((step) => step.run?.includes("node .smithers/flows/release/dist-tag-request.mjs"))
  const write = steps.findIndex((step) => step.run?.includes("npm dist-tag add"))
  assert.ok(checkout >= 0, "the workflow checks out the release scripts")
  assert.match(steps[checkout].with["sparse-checkout"], /\.smithers\/flows\/release/)
  assert.ok(check > checkout, "the request is checked after the checkout")
  assert.ok(check < write, "the request is checked before the write")
  const read = steps.findIndex((step) => step.run?.includes("npm view"))
  assert.ok(check < read && read < write, "before the registry is read")
  // The request check is a script of the checkout: it holds no npm credential.
  assert.equal(steps[check].env, undefined)
  // One list: no second rule for which names may move.
  assert.doesNotMatch(JSON.stringify(steps), /@smthrs\/\[a-z0-9-\]/)
})

test("the release's package list loads with no dependencies installed", () => {
  for (const file of ["published-packages.mjs", "dist-tag-request.mjs"]) {
    const source = readFileSync(new URL(`./${file}`, import.meta.url), "utf8")
    for (const [, specifier] of source.matchAll(/^import .* from "([^"]+)"$/gm)) {
      assert.ok(specifier.startsWith("node:") || specifier === "./published-packages.mjs", `${file} imports ${specifier}`)
    }
  }
})
