#!/usr/bin/env node
/**
 * Regenerates the docs' screenshots from the web app running on this machine.
 *
 *   node apps/site/scripts/capture-docs.mjs [--check] [--only id,id]
 *                                           [--origin https://localhost:1443] [--browser path]
 *
 * Start the app first, on a fresh local database (apps/mvp/docs/infrastructure.md#local).
 * Every shot in docs-shots.mjs is taken in light and dark in a 1440x900 @2x window and
 * written to docs/app/images as WebP beside captures.json. --check writes
 * nothing and fails when a shot looks different, a file is missing or was
 * replaced, or an image belongs to no shot.
 *
 * Pixels depend on the browser and the platform's fonts, so the manifest
 * records both and --check refuses to compare across them.
 */
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import { publishedImages } from "./app-docs-integration.mjs"
import { shots } from "./docs-shots.mjs"
import { appDocsImages } from "./sync-app-docs.mjs"

export const THEMES = ["light", "dark"]
const VIEWPORT = { width: 1440, height: 900 }
const MANIFEST = "captures.json"
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex")
const fileOf = (id, theme) => `${id}.${theme}.webp`

/** The app's origin, on this machine only: a deployment's pages hold people's data. */
export function localOrigin(value) {
  const url = new URL(value)
  if (!/^https?:$/.test(url.protocol) || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
    throw new Error(`${value} is not on this machine; screenshots come from the local app`)
  }
  return url.origin
}

/** The shots `only` names, or all of them; an unknown id throws. */
export function select(all, only) {
  if (only === undefined) return all
  const ids = only.split(",")
  const unknown = ids.filter((id) => !all.some((shot) => shot.id === id))
  if (unknown.length > 0) throw new Error(`no such shot: ${unknown.join(", ")}`)
  return all.filter((shot) => ids.includes(shot.id))
}

const readManifest = (directory) => {
  const path = join(directory, MANIFEST)
  const value = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {}
  return { environment: value.environment, shots: value.shots ?? {} }
}

/** Images in `directory` that no shot produces. */
export const orphans = (directory, all = shots) => {
  const files = new Set(all.flatMap(({ id }) => THEMES.map((theme) => fileOf(id, theme))))
  return publishedImages(directory).filter((name) => !files.has(name))
}

/** Writes each capture's WebP and records it; shots not captured this time keep their entry. */
export function write(directory, environment, captures, all = shots) {
  const manifest = readManifest(directory)
  const kept = all.filter(({ id }) => manifest.shots[id] && !captures.some((capture) => capture.id === id))
  if (kept.length > 0 && manifest.environment !== environment) {
    throw new Error(`the other screenshots were taken with ${manifest.environment}, not ${environment}; capture every shot`)
  }
  mkdirSync(directory, { recursive: true })
  const entries = { ...manifest.shots }
  for (const { id, theme, png, webp } of captures) {
    writeFileSync(join(directory, fileOf(id, theme)), webp)
    entries[id] = { ...entries[id], [theme]: { png: sha256(png), webp: sha256(webp) } }
  }
  const ordered = Object.fromEntries(all.filter(({ id }) => entries[id]).map(({ id }) => [id, entries[id]]))
  writeFileSync(join(directory, MANIFEST), JSON.stringify({ environment, shots: ordered }, null, 2) + "\n")
}

/** What differs between the committed screenshots and these captures, one line each. */
export function check(directory, environment, captures, all = shots) {
  const manifest = readManifest(directory)
  const problems = orphans(directory, all).map((name) => `${name}: no shot produces it`)
  const comparable = manifest.environment === environment
  if (!comparable) problems.push(`taken with ${manifest.environment ?? "an unrecorded browser"}, not ${environment}: capture again`)
  for (const { id, theme, png } of captures) {
    const file = fileOf(id, theme)
    const entry = manifest.shots[id]?.[theme]
    if (entry === undefined || !existsSync(join(directory, file))) problems.push(`${file}: missing`)
    else if (sha256(readFileSync(join(directory, file))) !== entry.webp) problems.push(`${file}: not the captured file`)
    else if (comparable && sha256(png) !== entry.png) problems.push(`${file}: changed`)
  }
  return problems
}

/** The PNG as WebP, encoded by the browser that took it. */
const encode = async (page, png) => {
  const url = await page.evaluate(async (source) => {
    const image = new Image()
    image.src = source
    await image.decode()
    const canvas = document.createElement("canvas")
    canvas.width = image.naturalWidth
    canvas.height = image.naturalHeight
    canvas.getContext("2d").drawImage(image, 0, 0)
    return canvas.toDataURL("image/webp", 0.9)
  }, `data:image/png;base64,${png.toString("base64")}`)
  if (!url.startsWith("data:image/webp;base64,")) throw new Error("this browser can't encode WebP")
  return Buffer.from(url.slice(url.indexOf(",") + 1), "base64")
}

/** One theme's captures, each on a device of its own, so no shot sees what another left. */
async function captureTheme(browser, origin, selected, theme) {
  const captures = []
  const converter = await browser.newPage()
  for (const { id, path, prepare } of selected) {
    const context = await browser.newContext({
      viewport: VIEWPORT, deviceScaleFactor: 2, colorScheme: theme, reducedMotion: "reduce",
      locale: "en-US", timezoneId: "UTC", ignoreHTTPSErrors: true, serviceWorkers: "block"
    })
    try {
      const page = await context.newPage()
      page.setDefaultTimeout(60_000)
      await page.goto(origin + path, { waitUntil: "domcontentloaded" })
      const part = await prepare(page)
      await page.evaluate(() => document.fonts.ready)
      const png = await (part ?? page).screenshot({ animations: "disabled" })
      captures.push({ id, theme, png, webp: await encode(converter, png) })
    } catch (error) {
      throw new Error(`${id} (${theme}): ${error.message}`, { cause: error })
    } finally {
      await context.close()
    }
  }
  return captures
}

const capture = async (browser, origin, selected) =>
  (await Promise.all(THEMES.map((theme) => captureTheme(browser, origin, selected, theme)))).flat()

async function main() {
  const { values } = parseArgs({
    options: {
      check: { type: "boolean", default: false },
      only: { type: "string" },
      origin: { type: "string", default: "https://localhost:1443" },
      browser: { type: "string" }
    }
  })
  const origin = localOrigin(values.origin)
  const selected = select(shots, values.only)
  const { chromium } = createRequire(new URL("../../mvp/package.json", import.meta.url))("@playwright/test")
  const browser = await chromium.launch({ args: ["--ignore-certificate-errors"], executablePath: values.browser })
  try {
    const environment = `Chromium ${browser.version()} on ${process.platform}-${process.arch}`
    const captures = await capture(browser, origin, selected)
    if (values.check) {
      const problems = check(appDocsImages, environment, captures)
      for (const problem of problems) console.error(`docs screenshots: ${problem}`)
      if (problems.length > 0) process.exitCode = 1
      else console.log(`docs screenshots: ${captures.length} checked, none changed`)
      return
    }
    write(appDocsImages, environment, captures)
    console.log(`docs screenshots: ${captures.length} written`)
    for (const name of orphans(appDocsImages)) console.log(`docs screenshots: no shot produces ${name}; delete it`)
  } finally {
    await browser.close()
  }
}

// Run as a script, not imported. realpath: a module URL names the resolved file.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) await main()
