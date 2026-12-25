/** Bounded subprocess capture for disposable installed-package release probes. */
import { spawn } from "node:child_process"
import { availableParallelism } from "node:os"

const posix = process.platform !== "win32"

// What a disposable consumer needs to find its toolchain, reach the registry
// and run the native helper under test. Names compare upper-cased: Windows
// spells `Path`, and proxies are conventionally lower-case.
const consumerNames = new Set([
  "PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "COMSPEC", "APPDATA", "LOCALAPPDATA", "USERPROFILE",
  "HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "TMP", "TEMP", "TERM", "LANG", "TZ", "CI",
  "PNPM_HOME", "BUN_INSTALL", "NODE_OPTIONS",
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR",
  "SMITHERS_NATIVE_HELPERS_DIR", "SMITHERS_WORKSPACE_JJ_EXPORT_BINARY", "SMITHERS_JJ_PATH"
])
const consumerPrefixes = ["LC_", "XDG_", "COREPACK_", "NPM_CONFIG_", "PNPM_CONFIG_"]
// A kept prefix still never carries a credential or a file of them: npm reads
// `npm_config_//host/:_authToken`, and `NPM_CONFIG_USERCONFIG` names the
// .npmrc that setup-node fills with `${NODE_AUTH_TOKEN}`.
const credentialName = /TOKEN|AUTH|PASSWORD|PASSWD|SECRET|CREDENTIAL|USERCONFIG|(?:^|_)KEY(?:$|_)/i

/**
 * The environment of every release consumer: installs, build scripts, imports,
 * compilers and CLI probes run downloaded code, so they get an allowlist of the
 * caller's environment and never its cache, registry or GitHub credentials.
 * Applying it twice changes nothing.
 */
export const consumerEnv = (env = process.env) =>
  Object.fromEntries(
    Object.entries(env).filter(([name, value]) => {
      const upper = name.toUpperCase()
      return value !== undefined && !credentialName.test(name) &&
        (consumerNames.has(upper) || consumerPrefixes.some((prefix) => upper.startsWith(prefix)))
    })
  )

/**
 * `text` with every credential the caller holds, and the password of any URL,
 * replaced by a marker. A consumer never receives these values, but one can
 * still read them from a file and print them into the release log.
 */
export const redactCredentials = (text, env = process.env) => {
  let redacted = text
  for (const [name, value] of Object.entries(env)) {
    if (credentialName.test(name) && typeof value === "string" && value.length >= 8) {
      redacted = redacted.split(value).join(`[redacted ${name}]`)
    }
  }
  return redacted.replace(/(\/\/[^\s/:@]+):[^\s/@]+@/g, "$1:[redacted]@")
}

/**
 * Runs one owned process group until stdout and stderr close, a deadline
 * expires, or the caller stops it. Every settlement kills the whole group and
 * destroys every pipe and awaits child closure, so descendants that inherited
 * them can neither keep the caller waiting nor outlive the probe.
 *
 * `input`, when given, is written to the process's stdin, which then stays
 * open until settlement: a stdio server exits at end of input, and a probe
 * that sent a request is waiting for the answer. Without it stdin is closed.
 * `onOutput(chunk, source, stop)` receives each stdout/stderr chunk until settlement.
 * The optional abort signal stops the group; onSpawn confirms successful startup.
 * Resolves `{ failure, code, signal }`; `failure` is set when the deadline
 * expired, the caller stopped the run with an error, or the process could not start.
 */
export const superviseProcess = (command, args, { cwd, env = process.env, input, timeoutMs, timeoutMessage = `Command timed out after ${timeoutMs} ms before its output closed`, signal: abortSignal, onSpawn = () => {}, onOutput = () => {} }) =>
  new Promise((resolve) => {
    if (abortSignal?.aborted) {
      resolve({ failure: abortSignal.reason, code: null, signal: null })
      return
    }
    let child
    try {
      child = spawn(command, args, { cwd, env, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"], detached: posix })
    } catch (error) {
      resolve({ failure: error, code: null, signal: null })
      return
    }
    let failure, outcome
    let settled = false, closed = false
    const finish = () => { if (closed) resolve({ failure, ...outcome }) }
    const settle = (code, signal) => {
      if (settled) return
      settled = true
      outcome = { code, signal }
      clearTimeout(deadline)
      abortSignal?.removeEventListener("abort", abort)
      if (child.pid !== undefined) {
        try {
          if (posix) process.kill(-child.pid, "SIGKILL")
          else child.kill("SIGKILL")
        } catch (error) {
          if (error.code !== "ESRCH") failure ??= error
        }
      }
      child.stdin?.destroy()
      child.stdout.destroy()
      child.stderr.destroy()
      finish()
    }
    const stop = (error) => {
      failure ??= error
      settle(null, null)
    }
    const abort = () => stop(abortSignal.reason)
    const deadline = timeoutMs === undefined ? undefined : setTimeout(() => stop(new Error(timeoutMessage)), timeoutMs)
    for (const source of ["stdout", "stderr"]) child[source].on("data", (chunk) => {
      if (!settled) {
        try { onOutput(chunk, source, stop) } catch (error) { stop(error) }
      }
    })
    child.once("spawn", () => { if (!settled) { try { onSpawn() } catch (error) { stop(error) } } })
    child.once("error", stop)
    child.once("close", (code, signal) => {
      closed = true
      if (!settled) settle(code, signal)
      else finish()
    })
    abortSignal?.addEventListener("abort", abort, { once: true })
    if (abortSignal?.aborted) abort()
    if (input !== undefined && !settled) {
      // A process that ends before reading its input breaks the pipe; its exit
      // is the settlement that reports it.
      child.stdin.on("error", () => {})
      child.stdin.write(input)
    }
  })

/**
 * Waits for stdout/stderr to close, not just for the child to exit. A broken
 * import must not hang the release gate or buffer unlimited diagnostic output,
 * and output held open past the deadline by a descendant is a failed probe.
 */
export const captureProcess = async (command, args, cwd, { timeoutMs = 120_000, maxOutputBytes = 1024 * 1024, env = process.env } = {}) => {
  const chunks = { stdout: [], stderr: [] }
  let bytes = 0
  const { failure, code, signal } = await superviseProcess(command, args, {
    cwd,
    env,
    timeoutMs,
    onOutput: (chunk, source, stop) => {
      if (bytes + chunk.length > maxOutputBytes) {
        chunks[source].push(chunk.subarray(0, maxOutputBytes - bytes))
        bytes = maxOutputBytes
        stop(new Error(`Command output exceeds its ${maxOutputBytes}-byte limit`))
        return
      }
      bytes += chunk.length
      chunks[source].push(chunk)
    }
  })
  const output = redactCredentials(Buffer.concat([...chunks.stdout, ...chunks.stderr]).toString("utf8"))
  const error = failure?.message
    ?? (code === 0 ? undefined : `Command failed: ${[command, ...args].join(" ")} ${signal === null ? `exited with ${code}` : `was killed by ${signal}`}`)
  return error === undefined ? { ok: true, output } : { ok: false, output: `${output}\n${error}` }
}

// Allow up to four concurrent package checks with at least 2 GiB available per
// worker. A constrained host still runs the entire manifest, one package at a time.
const packageSlots = () =>
  Math.max(1, Math.min(4, availableParallelism(), Math.floor((process.availableMemory?.() ?? 0) / 2 ** 31)))

/** Keep results in manifest order. On an exception drain active work before the caller removes the project. */
export const mapReleasePackages = async (packages, check, slots = packageSlots()) => {
  if (!Number.isSafeInteger(slots) || slots < 1) throw new RangeError("Expected a positive worker count")
  const results = []
  const pending = packages.entries()
  let failure
  const worker = async () => {
    while (!failure) {
      const next = pending.next()
      if (next.done) return
      const [index, member] = next.value
      try {
        results[index] = await check(member)
      } catch (error) {
        // Report the first failing package in workspace order, independent of timing.
        if (!failure || index < failure.index) failure = { index, error }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(slots, packages.length) }, worker))
  if (failure) throw failure.error
  return results
}

/** Each worker starts two distinct processes in sequence. A failed load is
 * a result, so both formats of every package are checked before reporting. */
export const probePackageImports = (entries, root, probe, slots) =>
  mapReleasePackages(entries, async (entry) => {
    const specifier = JSON.stringify(entry.name)
    const esm = await probe(process.execPath, ["--input-type=module", "--eval", `await import(${specifier})`], root)
    const cjs = await probe(process.execPath, ["--eval", `require(${specifier})`], root)
    return { entry, esm, cjs }
  }, slots)
