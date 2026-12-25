/**
 * Checks a request of `npm-dist-tag.yml` before it reads or writes the
 * registry: the package is one a release publishes, the version is exact, and
 * the tag is a lowercase word. A refused request prints one GitHub error line
 * and exits 1.
 *
 * The package list is the release's own (`published-packages.mjs`), so a
 * package the release publishes, such as `smithers-ci`, can have its tag moved,
 * and a name it does not publish, such as `smithers-orchestrator`, cannot.
 *
 * Add --check-bins on a separate read-only Linux runner to test CLI installs.
 * usage: PACKAGE=<name> VERSION=<version> TAG=<tag> node .smithers/flows/release/dist-tag-request.mjs [--check-bins]
 */
import { execFileSync } from "node:child_process"
import { accessSync, constants, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { publishedPackages } from "./published-packages.mjs"

/** Why a request is refused, or undefined when it may go ahead. */
export const refusal = ({ name, version, tag }) =>
  !publishedPackages.includes(name)
    ? `package must be one a release publishes (.smithers/flows/release/published-packages.mjs); got '${name}'.`
    : !/^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$/.test(version)
    ? `version must be an exact version such as 1.0.0-rc.8; got '${version}'.`
    : !/^[a-z][a-z0-9-]{0,63}$/.test(tag)
    ? `tag must be a lowercase word such as latest or next; got '${tag}'.`
    : undefined

// Kept dependency-free for the sparse checkout. The pack suite compares
// this entire map to the public manifests, including every alias.
export const cliBins = new Map([
  ["@smthrs/build-cli", ["smithers-build"]],
  ["@smthrs/cli", ["smithers", "smthrs"]],
  ["@smthrs/migrate", ["smithers-migrate"]],
  ["@smthrs/testing", ["smthrs-model-server"]],
  ["smithers-ci", ["smithers-ci"]],
  ["smthrs", ["smithers", "smthrs"]]
])

const declaredBin = (modules, name, version, binary) => {
  const root = realpathSync(join(modules, name))
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
  if (manifest.name !== name || manifest.version !== version) throw new Error(`Expected ${name}@${version}`)
  const target = manifest.bin?.[binary]
  if (!target) throw new Error(`${name}@${version} does not declare ${binary}`)
  const file = realpathSync(join(root, target))
  if (!file.startsWith(root + sep)) throw new Error(`${binary} is not supplied by ${name}@${version}`)
  accessSync(file, constants.X_OK)
  return { file, manifest }
}

const probeCli = (directory, file, binary, version) => {
  const run = (flag) => execFileSync(file, [flag], {
    cwd: directory, env: { PATH: process.env.PATH, HOME: directory }, encoding: "utf8", timeout: 30_000
  })
  if (!run("--version").trim().split(/[\s@]+/).includes(version)) {
    throw new Error(`${binary} --version did not report ${version}`)
  }
  // Some launchers answer --version without loading the program.
  if (!/\busage\b/i.test(run("--help"))) throw new Error(`${binary} --help did not print usage`)
}

export const checkInstalledBins = (directory, name, version) => {
  const modules = join(directory, "node_modules")
  for (const binary of cliBins.get(name)) {
    const { file, manifest } = declaredBin(modules, name, version, binary)
    const link = join(modules, ".bin", binary)
    const linked = realpathSync(link)
    if (linked !== file) {
      // npm may give either alias to the wrapper's exact CLI dependency.
      // In that layout the link alone would never exercise the wrapper.
      if (name !== "smthrs" || manifest.dependencies?.["@smthrs/cli"] !== version ||
          linked !== declaredBin(modules, "@smthrs/cli", version, binary).file) {
        throw new Error(`${binary} is not supplied by ${name}@${version}`)
      }
      probeCli(directory, file, binary, version)
    }
    // The model server and migration tool lack this startup contract.
    if (name === "smithers-ci" || name === "@smthrs/cli" || name === "smthrs") {
      probeCli(directory, link, binary, version)
    }
    console.log(`Verified ${name}@${version} executable ${binary}`)
  }
}

/** Strict install options shared with the packed-candidate check in release-consumers.mjs. */
export const binInstallFlags = ["--ignore-scripts", "--strict-peer-deps", "--engine-strict", "--no-fund", "--no-audit"]

const checkPublishedBins = (name, version) => {
  if (!cliBins.has(name)) return
  const directory = mkdtempSync(join(tmpdir(), "dist-tag-consumer-"))
  try {
    execFileSync("npm", [
      "install", "--prefix", directory, "--registry=https://registry.npmjs.org", ...binInstallFlags, `${name}@${version}`
    ], {
      cwd: directory, env: { PATH: process.env.PATH, HOME: directory }, stdio: "inherit", timeout: 480_000
    })
    checkInstalledBins(directory, name, version)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { PACKAGE: name = "", VERSION: version = "", TAG: tag = "" } = process.env
  const reason = refusal({ name, version, tag })
  if (reason !== undefined) {
    console.log(`::error::${reason}`)
    process.exitCode = 1
  } else if (process.argv[2] === "--check-bins") {
    checkPublishedBins(name, version)
  }
}
