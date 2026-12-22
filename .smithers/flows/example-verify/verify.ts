import * as Schema from "effect/Schema"
import * as cp from "node:child_process"
import * as crypto from "node:crypto"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { pathToFileURL } from "node:url"
import type * as Playwright from "playwright"
import { ManifestSchema, SafeFailure, SafeId } from "./types.ts"
import type {
  APIExample,
  DriftEntry,
  ExampleConfig,
  ExampleResult,
  StoredEntry,
  TerminalExample,
  UIExample,
  VerifyOptions
} from "./types.ts"

function assertNever(x: never): never {
  throw new Error(`Unexpected: ${String(x)}`)
}

function safe(err: unknown): string {
  if (err instanceof SafeFailure) return err.message
  return "Evidence capture failed"
}

function guardPath(root: string, rel: string): string {
  if (path.isAbsolute(rel) || rel.includes("..")) throw new SafeFailure("Invalid path")
  const full = path.resolve(root, rel)
  if (!full.startsWith(root + path.sep) && full !== root) throw new SafeFailure("Path escapes root")
  try {
    if (fs.lstatSync(full).isSymbolicLink()) throw new SafeFailure("Symlink not allowed")
  } catch (e) {
    if (e instanceof SafeFailure) throw e
  }
  return full
}

function digestDir(dir: string): string {
  const st = fs.lstatSync(dir, { throwIfNoEntry: false })
  if (!st) return ""
  if (st.isSymbolicLink() || !st.isDirectory()) throw new SafeFailure("Invalid evidence directory")
  const h = crypto.createHash("sha256")
  const entries = fs.readdirSync(dir).sort()
  if (entries.length === 0) return ""
  for (const f of entries) {
    const p = path.join(dir, f)
    const est = fs.lstatSync(p)
    if (est.isSymbolicLink() || est.isDirectory()) throw new SafeFailure("Invalid entry in evidence directory")
    if (!est.isFile()) throw new SafeFailure("Invalid entry in evidence directory")
    h.update(f)
    h.update(fs.readFileSync(p))
  }
  return h.digest("hex")
}

function hashInputs(root: string, cfg: ExampleConfig): string {
  const h = crypto.createHash("sha256")
  h.update(JSON.stringify(cfg))
  const sentinel = "<<MISSING>>"
  const sources: Array<string> = []
  if ("tape" in cfg && typeof cfg.tape === "string") sources.push(cfg.tape)
  if ("htmlFile" in cfg && typeof cfg.htmlFile === "string") sources.push(cfg.htmlFile)
  if ("setup" in cfg && typeof cfg.setup === "string") sources.push(cfg.setup)
  for (const s of sources) {
    h.update(s)
    try {
      h.update(fs.readFileSync(path.resolve(root, s)))
    } catch {
      h.update(sentinel)
    }
  }
  const paths = cfg.policy.changePaths
  if (paths !== undefined) {
    for (const p of paths) {
      h.update(p)
      try {
        h.update(fs.readFileSync(path.resolve(root, p)))
      } catch {
        h.update(sentinel)
      }
    }
  }
  return h.digest("hex")
}

function rev(root: string): string {
  try {
    return cp.execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"]
    }).trim()
  } catch {
    return "unknown"
  }
}

type State = Record<string, StoredEntry>

function loadState(p: string): State {
  try {
    const raw = JSON.parse(fs.readFileSync(p, "utf8")) as Record<string, unknown>
    const s: State = Object.create(null)
    for (const k of Object.keys(raw)) s[k] = raw[k] as StoredEntry
    return s
  } catch {
    return Object.create(null) as State
  }
}

function saveState(p: string, s: State): void {
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, JSON.stringify(s, null, 2))
}

function execP(cmd: string, args: ReadonlyArray<string>, opts: cp.ExecFileOptions): Promise<string> {
  return new Promise((resolve, reject) => {
    cp.execFile(cmd, [...args], opts, (err, stdout) => {
      if (err) reject(err)
      else resolve(String(stdout))
    })
  })
}

async function captureTerminal(root: string, cfg: TerminalExample, dir: string): Promise<ReadonlyArray<string>> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vhs-"))
  try {
    const gif = path.join(tmp, "out.gif"), txt = path.join(tmp, "out.txt")
    const src = fs.readFileSync(guardPath(root, cfg.tape), "utf8")
    if (/^\s*Output\b/mi.test(src)) throw new Error("Output directive not allowed in tape")
    const pre = [
      `Output out.gif`,
      `Output out.txt`,
      "Set TypingSpeed 50ms",
      ...(cfg.width !== undefined ? [`Set Width ${String(cfg.width)}`] : []),
      ...(cfg.height !== undefined ? [`Set Height ${String(cfg.height)}`] : [])
    ]
    const tape = path.join(tmp, "run.tape")
    fs.writeFileSync(tape, pre.join("\n") + "\n" + src)
    let vhsPath: string
    try {
      vhsPath = cp.execFileSync("which", ["vhs"], { encoding: "utf8" }).trim()
    } catch {
      throw new Error("blocked: vhs")
    }
    const allowedPath = [
      path.dirname(process.execPath),
      path.dirname(vhsPath),
      "/opt/homebrew/bin",
      "/bin",
      "/usr/bin"
    ].join(":")
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "vhome-"))
    try {
      await execP(vhsPath, [tape], {
        cwd: tmp,
        env: {
          PATH: allowedPath,
          HOME: tmpHome,
          USER: "demo",
          SHELL: "/bin/bash"
        },
        timeout: 300000
      })
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true })
    }
    if (
      !fs.existsSync(gif) || fs.statSync(gif).size === 0 ||
      !fs.existsSync(txt) || fs.statSync(txt).size === 0
    ) throw new Error("VHS empty output")
    fs.mkdirSync(dir, { recursive: true })
    fs.copyFileSync(gif, path.join(dir, "output.gif"))
    const raw = fs.readFileSync(txt, "utf8")
    const sanitized = raw.replace(/\/[\w/.+-]+/g, "[path]")
    fs.writeFileSync(path.join(dir, "output.txt"), sanitized)
    return [sanitized]
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}

async function captureUI(root: string, cfg: UIExample, dir: string): Promise<ReadonlyArray<string>> {
  let pw: typeof Playwright
  try {
    pw = await import("playwright")
  } catch {
    throw new Error("blocked: playwright")
  }
  let browser: Awaited<ReturnType<typeof pw.chromium.launch>>
  try {
    browser = await pw.chromium.launch({ headless: true })
  } catch {
    throw new Error("blocked: chromium")
  }
  try {
    const ctx = await browser.newContext({
      viewport: {
        width: cfg.viewportWidth !== undefined ? cfg.viewportWidth : 1280,
        height: cfg.viewportHeight !== undefined ? cfg.viewportHeight : 720
      }
    })
    const page = await ctx.newPage()
    await ctx.route("**/*", (route) => {
      void route.abort()
    })
    const html = fs.readFileSync(guardPath(root, cfg.htmlFile), "utf8")
    await page.setContent(html, { waitUntil: "load" })
    const maskLocators = cfg.mask !== undefined ? cfg.mask.map((s) => page.locator(s)) : []
    if (maskLocators.length > 0) {
      for (const loc of maskLocators) {
        await loc.evaluateAll((els) => {
          for (const el of els) (el as HTMLElement).style.visibility = "hidden"
        })
      }
    }
    fs.mkdirSync(dir, { recursive: true })
    const obs: Array<string> = []
    for (const c of cfg.checkpoints) {
      await page.locator(c.waitFor).first().waitFor({ timeout: 10000 })
      if (c.delayMs !== undefined) await new Promise((r) => setTimeout(r, c.delayMs))
      const img = path.join(dir, `${c.label}.png`)
      const screenshotOpts: Record<string, unknown> = { path: img, mask: maskLocators }
      if (c.selector !== undefined) {
        const el = page.locator(c.selector).first()
        await el.screenshot(screenshotOpts)
      } else if (c.clip !== undefined) {
        await page.screenshot({ ...screenshotOpts, clip: c.clip })
      } else {
        await page.screenshot(screenshotOpts)
      }
      let text = await page.locator("body").innerText()
      if (maskLocators.length > 0) {
        for (const loc of maskLocators) {
          const masked = await loc.allInnerTexts()
          for (const m of masked) if (m.length > 0) text = text.replaceAll(m, "[MASKED]")
        }
      }
      obs.push(text)
    }
    fs.writeFileSync(
      path.join(dir, "observation.txt"),
      obs.map((o) => o.replace(/\/[\w/.+-]+/g, "[path]")).join("\n---\n")
    )
    return obs
  } finally {
    await browser.close()
  }
}

function redactObj(v: unknown, rules: ReadonlyArray<{ type: string; name: string }>): unknown {
  if (v === null || typeof v !== "object") return v
  if (Array.isArray(v)) return v.map((i) => redactObj(i, rules))
  const o: Record<string, unknown> = {}
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    o[k] = rules.some((r) => (r.type === "body" || r.type === "nested") && r.name.toLowerCase() === k.toLowerCase())
      ? "[REDACTED]" :
      redactObj(val, rules)
  }
  return o
}

async function captureAPI(root: string, cfg: APIExample, dir: string): Promise<ReadonlyArray<string>> {
  const mod = await import(pathToFileURL(guardPath(root, cfg.setup)).href) as {
    start(): Promise<{ url: string; stop(): Promise<void> }>
  }
  const srv = await mod.start()
  try {
    const origin = new URL(srv.url), full = new URL(cfg.path, srv.url)
    if (full.origin !== origin.origin) throw new Error("Origin mismatch")
    if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(origin.hostname)) {
      throw new Error("Not loopback")
    }
    if (full.search !== "") throw new Error("URL query not allowed")
    if (full.username !== "" || full.password !== "") throw new Error("Credentials in URL not allowed")
    const resp = await fetch(full.href, { method: cfg.method, redirect: "error", signal: AbortSignal.timeout(10000) })
    const statusCfg = cfg.status
    const statusOk = (() => {
      if (statusCfg === undefined) return true
      const { expected: exp, operator: op } = statusCfg
      const s = resp.status
      return op === "eq" ? s === exp : op === "lt" ? s < exp : op === "gt" ?
        s > exp
        : op === "gte"
        ? s >= exp
        : op === "lte"
        ? s <= exp
        : false
    })()
    let body: unknown
    try {
      body = await resp.json()
    } catch {
      body = { _redacted: "non-JSON response" }
    }
    const defaultRedact = [
      { type: "header" as const, name: "authorization" },
      { type: "header" as const, name: "cookie" },
      { type: "header" as const, name: "set-cookie" },
      { type: "header" as const, name: "x-api-key" },
      { type: "header" as const, name: "proxy-authorization" },
      { type: "body" as const, name: "password" },
      { type: "body" as const, name: "secret" },
      { type: "body" as const, name: "token" },
      { type: "body" as const, name: "accessToken" },
      { type: "body" as const, name: "refreshToken" },
      { type: "body" as const, name: "apiKey" },
      { type: "body" as const, name: "api_key" },
      { type: "body" as const, name: "access_token" }
    ]
    const rules = [...defaultRedact, ...(cfg.redact !== undefined ? cfg.redact : [])]
    const bodyRules = rules.filter((r) => r.type === "body" || r.type === "nested")
    body = redactObj(body, bodyRules)
    const headerRules = rules.filter((r) => r.type === "header")
    const headers: Record<string, string> = {}
    resp.headers.forEach((v, k) => {
      headers[k] = headerRules.some((r) => r.name.toLowerCase() === k.toLowerCase()) ? "[REDACTED]" : v
    })
    const mismatches: Array<string> = []
    if (!statusOk && statusCfg !== undefined) {
      mismatches.push(`Status ${String(resp.status)} failed ${statusCfg.operator} ${String(statusCfg.expected)}`)
    }
    if (cfg.responseSchema !== undefined) {
      const schema = JSON.parse(cfg.responseSchema) as Record<string, string>
      if (typeof body === "object" && body !== null) {
        for (const [k, v] of Object.entries(schema)) {
          const actual = typeof (body as Record<string, unknown>)[k]
          if (actual !== v) mismatches.push(`Schema: ${k} expected ${v} got ${actual}`)
        }
      } else {
        for (const [k, v] of Object.entries(schema)) {
          mismatches.push(`Schema: ${k} expected ${v} got ${typeof body}`)
        }
      }
    }
    if (cfg.responseFields !== undefined && typeof body === "object" && body !== null) {
      const f: Record<string, unknown> = {}
      for (const k of cfg.responseFields) {
        if (k in (body as Record<string, unknown>)) {
          f[k] = (body as Record<string, unknown>)[k]
        }
      }
      body = f
    }
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, "request.json"), JSON.stringify({ method: cfg.method, path: cfg.path }, null, 2))
    fs.writeFileSync(path.join(dir, "response.json"), JSON.stringify({ status: resp.status, headers, body }, null, 2))
    const txt = `HTTP ${String(resp.status)}
${JSON.stringify(body, null, 2)}`
    fs.writeFileSync(path.join(dir, "observation.txt"), txt)
    if (mismatches.length > 0) {
      throw new SafeFailure(mismatches.join("; "))
    }
    return [txt]
  } finally {
    await srv.stop()
  }
}

function driftCheck(root: string, cfg: ExampleConfig, obs: ReadonlyArray<string>): ReadonlyArray<DriftEntry> {
  const asserts = cfg.docAssertions, docs = cfg.docPaths
  if (asserts === undefined || docs === undefined || docs.length === 0) return []
  const drift: Array<DriftEntry> = []
  for (const d of docs) {
    let content: string
    try {
      content = fs.readFileSync(path.resolve(root, d), "utf8")
    } catch {
      content = ""
    }
    for (const a of asserts) {
      const inObs = obs.some((o) => o.includes(a))
      const inDoc = content.includes(a)
      if (!inObs || !inDoc) {
        drift.push({ file: d, assertion: a, found: inObs && inDoc })
      }
    }
  }
  return drift
}

export async function verifyExamples(opts: VerifyOptions): Promise<ReadonlyArray<ExampleResult>> {
  const { root, manifestPath, outputDir, force, tick, only } = opts
  const manifest = Schema.decodeUnknownSync(ManifestSchema)(JSON.parse(fs.readFileSync(manifestPath, "utf8")))
  const ids = manifest.examples.map((e) => e.id)
  if (new Set(ids).size !== ids.length) throw new SafeFailure("Duplicate ids in manifest")
  if (only !== undefined) {
    const idSet = new Set(ids)
    for (const o of only) {
      Schema.decodeUnknownSync(SafeId)(o)
      if (!idSet.has(o)) throw new SafeFailure(`Unknown id: ${o}`)
    }
  }
  if (fs.lstatSync(outputDir, { throwIfNoEntry: false })?.isSymbolicLink()) throw new SafeFailure("Invalid output path")
  fs.mkdirSync(outputDir, { recursive: true })
  const sp = path.join(outputDir, "state.json")
  if (fs.lstatSync(sp, { throwIfNoEntry: false })?.isSymbolicLink()) throw new SafeFailure("Invalid output path")
  const state = loadState(sp)
  const results: Array<ExampleResult> = []
  const targets = only !== undefined
    ? manifest.examples.filter((e) => only.includes(e.id))
    : manifest.examples
  for (const cfg of targets) {
    const id = cfg.id, dir = path.join(outputDir, id), prev = state[id]
    const ih = hashInputs(root, cfg)
    try {
      if (!force) {
        if (tick && cfg.policy.manual === true && cfg.policy.everyMs === undefined) {
          results.push({ status: "skipped", id, reason: "manual-only" })
          continue
        }
        if (prev !== undefined) {
          let due = false
          if (
            tick && cfg.policy.everyMs !== undefined &&
            Date.now() - new Date(prev.capturedAt).getTime() >= cfg.policy.everyMs
          ) due = true
          if (ih !== "" && ih !== prev.inputHash) due = true
          if (!due) {
            const ad = digestDir(dir)
            if (ad !== "" && ad === prev.artifactDigest) {
              const drift = driftCheck(root, cfg, prev.observations)
              results.push({
                status: "reused",
                id,
                revision: prev.revision,
                capturedAt: prev.capturedAt,
                inputHash: prev.inputHash,
                artifactDigest: prev.artifactDigest,
                observations: prev.observations,
                drift
              })
              state[id] = { ...prev, drift: [...drift] }
              continue
            }
          }
        }
      }
      const revision = rev(root), capturedAt = new Date().toISOString()
      if (fs.existsSync(dir)) {
        const dst = fs.lstatSync(dir)
        if (dst.isSymbolicLink() || !dst.isDirectory()) throw new SafeFailure("Invalid output path")
        const existing = fs.readdirSync(dir).sort()
        for (const f of existing) {
          const fp = path.join(dir, f)
          const est = fs.lstatSync(fp)
          if (est.isSymbolicLink() || !est.isFile()) throw new SafeFailure("Invalid entry in output directory")
        }
      }
      const tmpCap = fs.mkdtempSync(path.join(outputDir, `.tmp-${id}-`))
      let obs: ReadonlyArray<string>
      try {
        switch (cfg.kind) {
          case "terminal":
            obs = await captureTerminal(root, cfg, tmpCap)
            break
          case "ui":
            obs = await captureUI(root, cfg, tmpCap)
            break
          case "api":
            obs = await captureAPI(root, cfg, tmpCap)
            break
          default:
            assertNever(cfg)
        }
        if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true })
        fs.renameSync(tmpCap, dir)
      } catch (capErr) {
        if (capErr instanceof SafeFailure) {
          const files = fs.readdirSync(tmpCap)
          if (files.length > 0) {
            if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true })
            fs.renameSync(tmpCap, dir)
          } else {
            fs.rmSync(tmpCap, { recursive: true, force: true })
          }
        } else {
          fs.rmSync(tmpCap, { recursive: true, force: true })
        }
        throw capErr
      }
      const ad = digestDir(dir), drift = driftCheck(root, cfg, obs)
      results.push({
        status: "captured",
        id,
        revision,
        capturedAt,
        inputHash: ih,
        artifactDigest: ad,
        observations: obs,
        drift
      })
      state[id] = {
        revision,
        capturedAt,
        inputHash: ih,
        artifactDigest: ad,
        observations: [...obs],
        drift: [...drift]
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : ""
      if (msg.startsWith("blocked: ")) {
        delete state[id]
        results.push({ status: "blocked", id, reason: msg })
      } else {
        delete state[id]
        results.push({ status: "failed", id, error: safe(err) })
      }
    }
  }
  saveState(sp, state)
  const rp = path.join(outputDir, "report.json")
  if (fs.lstatSync(rp, { throwIfNoEntry: false })?.isSymbolicLink()) throw new SafeFailure("Invalid output path")
  fs.writeFileSync(rp, JSON.stringify(results, null, 2))
  return results
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  const force = args.includes("--force"), tick = args.includes("--tick")
  const oi = args.indexOf("--only"), oa = oi >= 0 ? args[oi + 1] : undefined
  if (oi >= 0 && oa === undefined) {
    process.stderr.write("Missing --only argument\n")
    process.exitCode = 1
    process.exit()
  }
  const only = oa !== undefined ? oa.split(",") : undefined
  const root = process.cwd()
  verifyExamples({
    root,
    manifestPath: path.join(root, ".smithers/flows/example-verify/examples.json"),
    outputDir: path.join(root, ".flows/example-verify"),
    force,
    tick,
    only
  }).then((r) => {
    const bad = r.some((x) =>
      x.status === "failed" || x.status === "blocked" ||
      ((x.status === "captured" || x.status === "reused") && x.drift.length > 0)
    )
    process.stdout.write(JSON.stringify(r, null, 2) + "\n")
    process.exitCode = bad ? 1 : 0
  }).catch((e) => {
    process.stderr.write(safe(e) + "\n")
    process.exitCode = 1
  })
}
