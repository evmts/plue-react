/** Publish only the exact tarballs validated by the release manifest. */
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { renameSync, writeFileSync } from "node:fs"
import { readFile, readdir, writeFile, rename } from "node:fs/promises"
import { basename, join, resolve } from "node:path"

// The installer jobs run this module with no dependencies installed.
import { isMain } from "../../../packages/repo-targets/scripts/workspace-root.mjs"

export const integrity = (bytes) => `sha512-${createHash("sha512").update(bytes).digest("base64")}`

export const candidateIntegrity = (candidate) => integrity(Buffer.from(JSON.stringify(candidate)))

/** Seconds between registry attempts after a transient failure, and between version reads. */
const retryDelays = [10, 30, 60]

export const parseRetryAfter = (diagnostic, clock = Date.now) => {
  const secMatch = /retry-after[:\s]+(\d+(?:\.\d+)?)/i.exec(diagnostic)
  if (secMatch) {
    const seconds = Math.ceil(parseFloat(secMatch[1]))
    if (Number.isFinite(seconds) && seconds >= 0) return seconds
  }
  const dateMatch = /retry-after[:\s]+([A-Z][a-z]{2},\s[^\n]+)/i.exec(diagnostic)
  if (dateMatch) {
    const time = Date.parse(dateMatch[1].trim())
    if (Number.isFinite(time)) {
      const delta = Math.ceil((time - clock()) / 1000)
      if (delta >= 0) return delta
    }
  }
  return undefined
}

/** npm accepts an upload minutes before it serves the version. On the v1.0.0-rc.18
 * tag run (44620940500) the registry recorded each version 82 to 498 s (median
 * 138 s) after its upload started, out of upload order, so 45 of 51 outlasted a
 * 100 s read ladder per package and the train took 95 minutes. The train therefore
 * uploads every package without waiting, then re-reads every name not yet served
 * for up to 30 minutes after the last upload. Different bytes fail at once. */
const settleDelays = Array(60).fill(30)

/** Only stable versions have passed the blocking release gates required for a default install. */
export const consumerTags = ({ version }) => version.includes("-") ? ["next"] : ["latest"]

/** The CLI alias moves only after its dependencies have their consumer tags. */
const promotionOrder = (packages) => [
  ...packages.filter((entry) => entry.name !== "smthrs"),
  ...packages.filter((entry) => entry.name === "smthrs")
]

/** Show the same per-package tag policy in the local approval and the workflow. */
export const consumerTagSummary = (packages) => {
  const [primary] = consumerTags(packages[0])
  const extras = packages.flatMap((entry) => consumerTags(entry).slice(1).map((tag) => `${tag} for ${entry.name}`))
  return [primary, ...extras].join(", plus ")
}

export const publishPlan = (candidate, releaseTag) => {
  if (!releaseTag || candidate.source.tag !== releaseTag) throw new Error("Release tag mismatch in the publish plan")
  return promotionOrder(candidate.packages).map((entry) => {
    if (`v${entry.version}` !== releaseTag) throw new Error(`Invalid release entry: ${entry.name}`)
    return `${entry.name}@${entry.version} ${entry.filename} -> ${consumerTags(entry).join(", ")}\n`
  }).join("")
}

/** Record the relative release date without treating a clock or a build as shipment.
 * The Mac lifecycle and authenticated artifact receipt providers are not mounted
 * in this publisher yet (T-INS-07 / T-MNT-05). Keep stage M dark until they are.
 * Reuse this publisher rather than creating a second maintainer release path.
 */
export const maintainerReleasePlan = (candidate) => {
  const release = candidate.maintainerRelease
  if (!release || typeof release !== "object") throw new Error("Maintainer release record is required")
  const utc = (value) => {
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.000Z$/.test(value)) throw new Error("Release dates must be recorded in UTC")
    const time = Date.parse(value)
    if (!Number.isFinite(time) || new Date(time).toISOString() !== value) throw new Error("Invalid release date")
    return time
  }
  const launch = utc(release.launchUtc)
  const targetReleaseUtc = new Date(launch + 604800000).toISOString()
  if (release.targetReleaseUtc !== targetReleaseUtc) throw new Error("Maintainer target must be launch UTC plus seven calendar days")
  if (typeof release.launchVersion !== "string" || !release.launchVersion.trim() || release.launchVersion === candidate.source?.tag?.replace(/^v/, "")) throw new Error("Distinct launch and maintainer versions are required")
  // Availability is an observation, never inferred from the requested date.
  if (release.availableUtc !== null && release.availableUtc !== undefined) {
    const available = utc(release.availableUtc)
    if (available < launch + 604800000 || available >= launch + 691200000) throw new Error("Artifact availability must be on UTC day seven")
  }
  return { launchUtc: release.launchUtc, targetReleaseUtc, availableUtc: release.availableUtc ?? null,
    launchVersion: release.launchVersion, releaseVersion: candidate.source?.tag?.replace(/^v/, ""),
    requiredChecks: ["C-MNT-01", "C-MNT-02", "C-MNT-03", "C-MNT-04", "C-MNT-05", "C-MNT-06", "C-REL-03", "C-SEC-02", "C-SEC-03", "C-COL-04", "C-MCH-06"],
    state: "blocked" }
}

const requireReleaseProviders = (candidate) => {
  if (candidate.releaseStage !== undefined && !["launch", "M"].includes(candidate.releaseStage)) throw new Error("Unknown release stage")
  if (candidate.releaseStage === "M" || Object.hasOwn(candidate, "maintainerRelease")) {
    if (candidate.releaseStage !== "M") throw new Error("Maintainer release must declare stage M")
    maintainerReleasePlan(candidate)
    // Caller-written check links or passed markers cannot authorize publication.
    // No alternate publisher, root step, timer unlock or receipt bypass is added.
    throw new Error("Maintainer publication disabled: authenticated Mac upgrade, dependency, security, docs and artifact journey receipts are unavailable (T-MNT-05)")
  }
}

/** The manifest, legacy pack roster and every local artifact must describe the same train. */
export const verifyLocalCandidate = async (directory, candidate) => {
  if (candidate?.schemaVersion !== 1 || !Array.isArray(candidate.packages) || candidate.packages.length === 0 || !candidate.source) throw new Error("Invalid release manifest")
  const roster = JSON.parse(await readFile(join(directory, "manifest.json"), "utf8"))
  if (JSON.stringify(roster) !== JSON.stringify(candidate.packages)) throw new Error("Release manifest does not match the smoke-test package roster")
  const names = new Set()
  const filenames = new Set()
  for (const entry of candidate.packages) {
    if (typeof entry.name !== "string" || entry.name.length === 0 || names.has(entry.name) || typeof entry.filename !== "string" || !entry.filename.endsWith(".tgz") || entry.filename.includes("\\") || basename(entry.filename) !== entry.filename || filenames.has(entry.filename)) throw new Error(`Invalid release entry: ${entry.name}`)
    names.add(entry.name)
    filenames.add(entry.filename)
    if (integrity(await readFile(join(directory, entry.filename))) !== entry.integrity) throw new Error(`Local tarball integrity mismatch: ${entry.name}`)
  }
  const tarballs = (await readdir(directory)).filter((name) => name.endsWith(".tgz")).sort()
  if (JSON.stringify(tarballs) !== JSON.stringify([...filenames].sort())) throw new Error("Release archive contains tarballs outside the tested roster")
}

/** Called only after every installed-consumer probe succeeds; changes during testing invalidate it. */
export const recordSmokeSuccess = async (directory, candidate) => {
  const current = JSON.parse(await readFile(join(directory, "release-manifest.json"), "utf8"))
  if (candidateIntegrity(current) !== candidateIntegrity(candidate)) throw new Error("Release manifest changed during smoke testing")
  await verifyLocalCandidate(directory, candidate)
  await writeFile(join(directory, "smoke-evidence.json"), JSON.stringify({
    schemaVersion: 1,
    status: "passed",
    candidateIntegrity: candidateIntegrity(candidate),
    command: "node .smithers/flows/release/smoke-release.mjs <pack-directory>",
    toolchain: { node: process.version, platform: process.platform, arch: process.arch },
    completedAt: new Date().toISOString()
  }, null, 2) + "\n")
}

/** The `@scope` of a scoped package name, or undefined for an unscoped one. */
export const scopeOf = (name) => name.startsWith("@") && name.includes("/") ? name.slice(0, name.indexOf("/")) : undefined

/** `allowNewNames` (RELEASE_ALLOW_NEW_NAMES): exact package names, comma separated. */
export const parseAllowNewNames = (value = "") => {
  const names = value.split(",").map((name) => name.trim()).filter((name) => name !== "")
  for (const name of names) {
    if (!/^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/.test(name)) throw new Error(`allowNewNames takes exact package names, comma separated: ${name}`)
  }
  return names
}

/**
 * Refuse a new name the release credentials cannot create. The release token
 * creates names in the scope it was granted, and trusted publishing creates
 * none. The v1.0.0-rc.18 tag run (44620940500) created `@smthrs/fuzz`,
 * `@smthrs/platform-cloudflare` and `@smthrs/views` with the token, then the
 * unscoped `smithers-ci` answered 403 after 49 immutable uploads, leaving
 * `smthrs` unpublished and no consumer tag moved.
 *
 * A new name is admitted when npm already serves another package of the roster
 * in its scope, or when `allowNewNames` lists it exactly. An unscoped name, or
 * one in a scope with no existing roster package, is refused. `readName`
 * answers the name, or undefined when npm has no package of that name; any
 * other answer fails closed. Entries outside `unread` are already on npm.
 */
export const requireCreatableNames = async (roster, unread, { readName, allowNewNames = [], log = console.log }) => {
  for (const name of allowNewNames) {
    if (!roster.some((entry) => entry.name === name)) throw new Error(`allowNewNames names a package outside this candidate: ${name}`)
  }
  const existing = new Set(roster.filter((entry) => !unread.includes(entry)).map((entry) => entry.name))
  const fresh = []
  for (const entry of unread) {
    const answer = await readName(entry.name)
    if (answer === entry.name) existing.add(entry.name)
    else if (answer === undefined) fresh.push(entry)
    else throw new Error(`Registry name check unavailable: ${entry.name}`)
  }
  const established = new Set([...existing].map(scopeOf).filter((scope) => scope !== undefined))
  const refused = []
  for (const entry of fresh) {
    if (established.has(scopeOf(entry.name))) log(`New npm name ${entry.name}: its scope ${scopeOf(entry.name)} already holds packages of this candidate, so the release token creates it.`)
    else if (allowNewNames.includes(entry.name)) log(`allowNewNames admitted ${entry.name}: npm has no package of that name, and this run creates it.`)
    else refused.push(entry)
  }
  if (refused.length === 0) return
  throw new Error([
    `npm has no package named ${refused.map((entry) => entry.name).join(", ")}. The release credentials cannot create it: the release token creates names only in a scope it was granted, taken here as a scope that already holds a published package of this candidate, and trusted publishing creates none. No package of this candidate is uploaded until npm knows these names. For each name, the npm account owner:`,
    "  1. Publishes it once by hand from this candidate's own tarball, in the candidate's release-candidate-<run id> archive. The resume's integrity check accepts only those bytes:",
    ...refused.map((entry) => `       npm publish ${entry.filename} --access public --tag staging --provenance=false`),
    "  2. Gives the release credentials the name: adds it to the packages of the NPM_TOKEN token and configures its trusted publisher.",
    "  3. Resumes this candidate as .smithers/flows/release/release-resume.md says (\"A package name that is new to npm\").",
    "Once the release token can create such a name, list it in allowNewNames (the Release workflow input, or RELEASE_ALLOW_NEW_NAMES), comma separated, instead."
  ].join("\n"))
}

/** Preflight the whole train before any publish: an existing mismatch refuses all missing packages. */
export const preflight = async (directory, candidate, { sourceSha, releaseTag, readRegistry, readName, allowNewNames = [], log = console.log }) => {
  requireReleaseProviders(candidate)
  await verifyLocalCandidate(directory, candidate)
  if (candidate.source.sha !== sourceSha || candidate.source.tag !== releaseTag || candidate.source.dirty !== false) throw new Error("Release source/tag does not match the clean tested candidate")
  const evidence = JSON.parse(await readFile(join(directory, "smoke-evidence.json"), "utf8"))
  if (evidence.schemaVersion !== 1 || evidence.status !== "passed" || evidence.candidateIntegrity !== candidateIntegrity(candidate)) throw new Error("Release candidate has no matching successful smoke evidence")
  const pending = []
  for (const entry of candidate.packages) {
    if (entry.version !== releaseTag.replace(/^v/, "")) throw new Error(`Invalid release entry: ${entry.name}`)
    const existing = await readRegistry(`${entry.name}@${entry.version}`)
    if (existing === undefined) pending.push(entry)
    else if (existing !== entry.integrity) throw new Error(`Registry integrity mismatch or unavailable: ${entry.name}`)
  }
  // A version npm already serves proves its name exists, so a resume after a
  // name was published by hand reads only the names still pending.
  await requireCreatableNames(candidate.packages, pending, { readName, allowNewNames, log })
  return pending
}

export const publishCandidate = async (directory, candidate, options) => {
  const pending = await preflight(directory, candidate, options)
  // A staging upload must not move the default, even for a new name.
  const defaults = new Map()
  for (const entry of candidate.packages) {
    if (!consumerTags(entry).includes("latest")) defaults.set(entry.name, await options.readTag(entry, "latest"))
  }
  const published = []
  const awaiting = []
  const promoted = []
  const uploadTimes = new Map()
  const packageStates = new Map()
  const candidateId = candidateIntegrity(candidate)
  try {
    const prior = JSON.parse(await readFile(join(directory, "publish-receipt.json"), "utf8"))
    if (prior.schemaVersion === 1 && prior.candidateIntegrity === candidateId) {
      if (prior.uploadedAt) {
        for (const [name, time] of Object.entries(prior.uploadedAt)) uploadTimes.set(name, time)
      }
      if (prior.packageStates) {
        for (const [name, state] of Object.entries(prior.packageStates)) packageStates.set(name, state)
      }
    }
  } catch (e) {
    if (e?.code !== "ENOENT") throw new Error(`Corrupt or unreadable publish receipt: ${e?.message ?? e}`)
  }
  for (const entry of candidate.packages) {
    if (!pending.some((p) => p.name === entry.name)) {
      const prior = packageStates.get(entry.name)
      if (prior && prior.state !== "verified") {
        packageStates.set(entry.name, { state: "verified", uploadedAt: prior.uploadedAt })
      }
    }
  }
  const receiptData = () => ({ schemaVersion: 1, source: candidate.source, candidateIntegrity: candidateId, published, promoted, awaiting: awaiting.map((entry) => entry.name), uploadedAt: Object.fromEntries(uploadTimes), packageStates: Object.fromEntries(packageStates) })
  const atomicRecord = async () => {
    const content = JSON.stringify(receiptData(), null, 2) + "\n"
    const tmp = join(directory, `.publish-receipt.${process.pid}.tmp`)
    await writeFile(tmp, content)
    await rename(tmp, join(directory, "publish-receipt.json"))
  }
  const record = atomicRecord
  const syncRecord = () => {
    const content = JSON.stringify(receiptData(), null, 2) + "\n"
    const tmp = join(directory, `.publish-receipt.${process.pid}.tmp`)
    writeFileSync(tmp, content)
    renameSync(tmp, join(directory, "publish-receipt.json"))
  }
  const served = async (entry) => {
    const observed = await options.readRegistry(`${entry.name}@${entry.version}`)
    if (observed !== undefined && observed !== entry.integrity) throw new Error(`Published integrity could not be verified: ${entry.name}`)
    return observed !== undefined
  }
  for (const [index, entry] of pending.entries()) {
    const priorState = packageStates.get(entry.name)
    if (priorState?.uploadedAt && (priorState.state === "uncertain" || priorState.state === "pending" || priorState.state === "verified")) {
      if (await served(entry)) {
        published.push(entry.name)
        packageStates.set(entry.name, { state: "verified", uploadedAt: priorState.uploadedAt })
      } else {
        awaiting.push(entry)
      }
      await record()
      if (index < pending.length - 1) await options.pause?.(2)
      continue
    }
    if (priorState?.state === "retry" && priorState.retryAt) {
      const remaining = Math.max(0, (new Date(priorState.retryAt).getTime() - (options.clock?.() ?? Date.now())) / 1000)
      if (remaining > 0) await options.pause?.(Math.ceil(remaining))
      if (await served(entry)) {
        published.push(entry.name)
        packageStates.set(entry.name, { state: "verified", uploadedAt: priorState.uploadedAt })
        await record()
        if (index < pending.length - 1) await options.pause?.(2)
        continue
      }
      if ((priorState.attempts ?? 0) >= retryDelays.length) {
        throw new Error(`Retry budget exhausted for ${entry.name} after ${priorState.attempts} attempts`)
      }
    }
    if (integrity(await readFile(join(directory, entry.filename))) !== entry.integrity) throw new Error(`Local tarball integrity mismatch: ${entry.name}`)
    uploadTimes.set(entry.name, new Date().toISOString())
    packageStates.set(entry.name, { state: "pending", uploadedAt: uploadTimes.get(entry.name) })
    await record()
    const startAttempt = priorState?.state === "retry" ? (priorState.attempts ?? 0) : 0
    let status
    try {
      status = await options.publish(join(directory, entry.filename), entry, (stateUpdate) => {
        packageStates.set(entry.name, { ...stateUpdate, uploadedAt: uploadTimes.get(entry.name) })
        syncRecord()
      }, startAttempt)
    } catch (e) {
      const current = packageStates.get(entry.name)
      if (current?.state !== "retry" && current?.state !== "uncertain") {
        packageStates.set(entry.name, { state: "rejected", uploadedAt: uploadTimes.get(entry.name) })
      }
      try { syncRecord() } catch {}
      throw e
    }
    if (status === "uncertain") {
      awaiting.push(entry)
      packageStates.set(entry.name, { state: "uncertain", uploadedAt: uploadTimes.get(entry.name) })
    } else if (await served(entry)) {
      published.push(entry.name)
      packageStates.set(entry.name, { state: "verified", uploadedAt: uploadTimes.get(entry.name) })
    } else {
      awaiting.push(entry)
      packageStates.set(entry.name, { state: "uncertain", uploadedAt: uploadTimes.get(entry.name) })
    }
    await record()
    if (index < pending.length - 1) await options.pause?.(2)
  }
  for (const delay of [...settleDelays, undefined]) {
    for (const entry of [...awaiting]) {
      if (!(await served(entry))) continue
      awaiting.splice(awaiting.indexOf(entry), 1)
      published.push(entry.name)
      packageStates.set(entry.name, { state: "verified", uploadedAt: uploadTimes.get(entry.name) ?? packageStates.get(entry.name)?.uploadedAt })
      await record()
    }
    if (awaiting.length === 0) break
    if (delay !== undefined) await options.pause?.(delay)
  }
  if (awaiting.length) throw new Error(`Published integrity could not be verified: ${awaiting.map((entry) => entry.name).join(", ")}`)
  // Existing versions on a resume also need to be served before any consumer
  // tag moves. The tested roster is dependency ordered; the CLI alias moves last.
  for (const entry of candidate.packages) {
    let verified = await options.verifyVersion(entry)
    for (const delay of [...retryDelays, ...settleDelays]) {
      if (verified) break
      await options.pause?.(delay)
      verified = await options.verifyVersion(entry)
    }
    if (!verified) throw new Error(`Published version is not served: ${entry.name}@${entry.version}`)
  }
  if (options.verifyTarballIntegrity) {
    for (const entry of candidate.packages) {
      await options.verifyTarballIntegrity(entry)
    }
  }
  await record()
  for (const entry of promotionOrder(candidate.packages)) {
    // Idempotent tag writes recover a partial promotion without trusting a
    // local receipt over the registry or publishing immutable versions twice.
    // A resumed older train never moves a consumer tag back: a newer version
    // keeps it, and npm-dist-tag.yml remains the deliberate way to move it.
    for (const tag of consumerTags(entry)) {
      const current = await options.readTag(entry, tag)
      // Loaded here, not at the top: the installer jobs import this module for
      // its candidate checks with no dependencies installed, and never promote.
      const { gt } = await import("semver")
      if (current !== undefined && gt(current, entry.version)) continue
      await options.promote(entry, tag)
      // npm can acknowledge a write before the registry serves it. Recheck
      // the read only. A resume can safely retry the write after a failure.
      let observed = await options.readTag(entry, tag)
      for (const delay of retryDelays) {
        if (observed === entry.version) break
        await options.pause?.(delay)
        observed = await options.readTag(entry, tag)
      }
      if (observed !== entry.version) {
        throw new Error(`Unverified npm tag: ${entry.name}@${tag} did not resolve to ${entry.version}`)
      }
      if (!promoted.includes(entry.name)) promoted.push(entry.name)
      await record()
    }
  }
  for (const entry of candidate.packages) {
    if (defaults.has(entry.name) && await options.readTag(entry, "latest") !== defaults.get(entry.name)) {
      throw new Error(`Unexpected change to ${entry.name}@latest during prerelease. Check registry history before resuming.`)
    }
  }
  return published
}

const MAX_TARBALL_BYTES = 50 * 1024 * 1024

export const registryTarballUrl = (name, version) => {
  if (!/^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/.test(name)) throw new Error(`Invalid package name for tarball URL: ${name}`)
  if (!/^[0-9]+\.[0-9]+\.[0-9]+(?:-[a-zA-Z0-9._-]+)?$/.test(version)) throw new Error(`Invalid version for tarball URL: ${version}`)
  const unscoped = name.includes("/") ? name.slice(name.indexOf("/") + 1) : name
  return `https://registry.npmjs.org/${name}/-/${unscoped}-${version}.tgz`
}

const defaultFetchTarball = (name, version) => {
  const url = registryTarballUrl(name, version)
  return execFileSync("curl", [
    "-q", "-sSf", "--proto", "=https", "--max-redirs", "0",
    "--max-filesize", String(MAX_TARBALL_BYTES),
    "--connect-timeout", "30", "--max-time", "120", url
  ], { stdio: ["pipe", "pipe", "pipe"], timeout: 180_000, maxBuffer: MAX_TARBALL_BYTES })
}

/** Keep registry throttling and detached-tag publication behind the verified candidate boundary. */
export const registryPublisher = ({
  run = execFileSync, pause = (seconds) => execFileSync("sleep", [String(seconds)]), env = process.env,
  clock = Date.now, random = Math.random,
  fetchTarball = defaultFetchTarball
} = {}) => {
  // The release workflow grants no token fallback. Keep registry reads
  // available for dry runs, but refuse to write without its separate npm.
  const trustedNpm = env.RELEASE_TRUSTED_NPM
  const trustedOnly = env.RELEASE_TRUSTED_ONLY === "true"
  if (trustedNpm && (!env.ACTIONS_ID_TOKEN_REQUEST_URL || !env.ACTIONS_ID_TOKEN_REQUEST_TOKEN)) {
    throw new Error("Trusted npm publishing requires GitHub Actions id-token: write")
  }
  const trusted = () => {
    if (trustedOnly && !trustedNpm) throw new Error("Trusted npm publishing requires RELEASE_TRUSTED_NPM")
    return Boolean(trustedNpm)
  }
  // setup-node's user config interpolates NODE_AUTH_TOKEN. Exclude both it
  // and the repository credential from the trusted publisher's children.
  const trustedEnv = {
    ...Object.fromEntries(Object.entries(env).filter(([key]) =>
      /^(?:PATH|HOME|CI|GITHUB_[A-Z_]+|RUNNER_ENVIRONMENT|ACTIONS_ID_TOKEN_REQUEST_(?:TOKEN|URL))$/.test(key) && key !== "GITHUB_TOKEN"
    )),
    NPM_CONFIG_USERCONFIG: "/dev/null"
  }
  const invoke = (args, allowMissing, recovered, command = "pnpm") => {
    for (let attempt = 0;; attempt++) {
      try {
        const options = { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 180_000 }
        if (command === "trusted-npm") {
          return run(process.execPath, [trustedNpm, ...args], { ...options, env: trustedEnv })
        }
        return run(command, args, options)
      } catch (error) {
        const diagnostic = `${error.code ?? ""}\n${error.stdout ?? ""}\n${error.stderr ?? ""}\n${error.message ?? ""}`
        // A new name answers 404; a missing version of an existing name answers
        // ERR_PNPM_PACKAGE_NOT_FOUND with no status code.
        if (allowMissing && /\bE?404\b|\bERR_PNPM_PACKAGE_NOT_FOUND\b/.test(diagnostic)) return undefined
        const transient = /\b(?:ERR_PNPM_FETCH_|E)?(?:429|5[0-9][0-9])\b/.test(diagnostic) ||
          /\b(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|ESOCKETTIMEDOUT|EAI_AGAIN|EPIPE|ENETUNREACH|EHOSTUNREACH)\b|socket hang up/i.test(diagnostic)
        if (!transient) throw error
        // A disconnected publish may already have reached the registry. Only
        // an exact integrity match turns its lost acknowledgement into success.
        if (recovered?.()) return undefined
        if (attempt >= retryDelays.length) throw error
        const retryAfter = parseRetryAfter(diagnostic, clock)
        const baseDelay = retryDelays[attempt]
        const minDelay = retryAfter !== undefined ? Math.max(retryAfter, baseDelay) : baseDelay
        const delay = minDelay + Math.floor(baseDelay * random() * 0.25)
        pause(delay)
      }
    }
  }
  const readRegistry = (spec) => {
    const output = invoke(["view", spec, "dist.integrity", "--json"], true)
    if (output === undefined) return undefined
    const value = JSON.parse(output)
    if (typeof value !== "string" || !value.startsWith("sha512-")) throw new Error(`Registry returned no verifiable integrity for ${spec}`)
    return value
  }
  const verifyTarballIntegrity = (entry) => {
    const bytes = fetchTarball(entry.name, entry.version)
    const fetched = integrity(bytes)
    if (fetched !== entry.integrity) throw new Error(`Registry tarball integrity mismatch: ${entry.name}@${entry.version} (fetched ${fetched.slice(0, 24)}..., expected ${entry.integrity.slice(0, 24)}...)`)
    return fetched
  }
  return { pause, clock, readRegistry, verifyTarballIntegrity,
    // A bare name answers 404 only when npm has no package of that name;
    // a missing version is not asked here.
    readName: (name) => {
      const output = invoke(["view", name, "name", "--json"], true, undefined, "npm")
      if (output === undefined && (trustedOnly || trustedNpm)) {
        throw new Error(`Trusted publishing requires an existing npm package: ${name}. Bootstrap the name and configure its GitHub publisher before resuming.`)
      }
      return output === undefined ? undefined : JSON.parse(output)
    },
    verifyVersion: (entry) => {
      const output = invoke(["view", `${entry.name}@${entry.version}`, "version", "--json"], true, undefined, "npm")
      return output !== undefined && JSON.parse(output) === entry.version
    },
    // A new name answers 404 and a name without the tag prints nothing.
    readTag: (entry, tag) => {
      const output = invoke(["view", entry.name, `dist-tags.${tag}`, "--json"], true, undefined, "npm")
      return output?.trim() ? JSON.parse(output) : undefined
    },
    promote: (entry, tag = entry.version.includes("-") ? "next" : "latest") => invoke(["dist-tag", "add", `${entry.name}@${entry.version}`, tag], false, undefined, trusted() ? "trusted-npm" : "npm"),
    publish: (tarball, entry, onStateChange, startAttempt = 0) => {
      const pubArgs = ["publish", tarball, "--provenance", "--access", "public", "--tag", "staging", ...(trusted() ? [] : ["--no-git-checks"])]
      const command = trusted() ? "trusted-npm" : "pnpm"
      for (let attempt = startAttempt;; attempt++) {
        try {
          const opts = { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 180_000 }
          if (command === "trusted-npm") run(process.execPath, [trustedNpm, ...pubArgs], { ...opts, env: trustedEnv })
          else run(command, pubArgs, opts)
          return "ok"
        } catch (error) {
          const diagnostic = `${error.code ?? ""}\n${error.stdout ?? ""}\n${error.stderr ?? ""}\n${error.message ?? ""}`
          const is429 = /\b(?:ERR_PNPM_FETCH_|E)?429\b/.test(diagnostic)
          const is5xx = /\b(?:ERR_PNPM_FETCH_|E)?5[0-9][0-9]\b/.test(diagnostic) && !is429
          const isConn = /\b(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|ESOCKETTIMEDOUT|EAI_AGAIN|EPIPE|ENETUNREACH|EHOSTUNREACH)\b|socket hang up/i.test(diagnostic)
          if (!is429 && !is5xx && !isConn) throw error
          if (isConn && onStateChange) onStateChange({ state: "uncertain", attempts: attempt })
          const existing = readRegistry(`${entry.name}@${entry.version}`)
          if (existing === entry.integrity) return "ok"
          if (existing !== undefined) throw new Error(`Registry integrity mismatch or unavailable: ${entry.name}`)
          if (isConn) return "uncertain"
          if (attempt >= retryDelays.length) throw error
          const retryAfter = is429 ? parseRetryAfter(diagnostic, clock) : undefined
          const baseDelay = retryDelays[attempt]
          const minDelay = retryAfter !== undefined ? Math.max(retryAfter, baseDelay) : baseDelay
          const delay = minDelay + Math.floor(baseDelay * random() * 0.25)
          if (onStateChange) onStateChange({ state: "retry", retryAt: new Date(clock() + delay * 1000).toISOString(), attempts: attempt + 1 })
          pause(delay)
          const postSleep = readRegistry(`${entry.name}@${entry.version}`)
          if (postSleep === entry.integrity) return "ok"
          if (postSleep !== undefined) throw new Error(`Registry integrity mismatch or unavailable: ${entry.name}`)
          if (onStateChange) onStateChange({ state: "pending", attempts: attempt + 1 })
        }
      }
    } }
}

export const registryIntegrity = (spec) => registryPublisher().readRegistry(spec)

export const registryName = (name) => registryPublisher().readName(name)

if (isMain(import.meta) && process.argv[2] === "--check-names") {
  // A dry run of a new candidate never reaches the preflight, so its publish
  // plan step runs this. It reads every name: a new one would stop the real run.
  const directory = resolve(process.argv[3] ?? "dist/release-packs")
  const candidate = JSON.parse(await readFile(join(directory, "release-manifest.json"), "utf8"))
  await verifyLocalCandidate(directory, candidate)
  const plan = publishPlan(candidate, process.env.RELEASE_TAG ?? candidate.source.tag)
  await requireCreatableNames(candidate.packages, candidate.packages, {
    readName: registryName, allowNewNames: parseAllowNewNames(process.env.RELEASE_ALLOW_NEW_NAMES)
  })
  if (process.env.PUBLISH_ORDER) await writeFile(process.env.PUBLISH_ORDER, plan)
  console.log(`Name preflight passed for ${candidate.packages.length} packages. Write permissions remain unverified.`)
} else if (isMain(import.meta)) {
  const directory = resolve(process.argv[2] ?? "dist/release-packs")
  const candidate = JSON.parse(await readFile(join(directory, "release-manifest.json"), "utf8"))
  const releaseTag = process.env.RELEASE_TAG
  if (!releaseTag) throw new Error("RELEASE_TAG is required")
  const sourceSha = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim()
  const tagSha = execFileSync("git", ["rev-parse", "--verify", `refs/tags/${releaseTag}^{commit}`], { encoding: "utf8" }).trim()
  if (sourceSha !== tagSha) throw new Error("The checked-out source is not the requested release tag")
  await publishCandidate(directory, candidate, {
    sourceSha, releaseTag, allowNewNames: parseAllowNewNames(process.env.RELEASE_ALLOW_NEW_NAMES), ...registryPublisher()
  })
}
