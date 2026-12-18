import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { describe, it } from "node:test"
import { pathToFileURL } from "node:url"
import { chromium } from "playwright"
import { SmithersR2Manifest, SmithersReviewApp, SmithersVerificationMatrix } from "../harness/target.ts"
import { createReleaseReviewAlchemyConfig } from "../review-app/alchemy.run.ts"
import { buildReviewAppBundle } from "../review-app/build.ts"
import worker, { resolveR2ObjectKey, type ReviewWorkerEnv } from "../review-app/worker.ts"

const REPO_ROOT = resolve(import.meta.dirname, "../..")

describe("Smithers Release Review App build, worker, and targets", () => {
  it("builds a self-contained static Release Review App bundle with embedded data and media", () => {
    const tmpOut = mkdtempSync(join(tmpdir(), "smithers-review-app-"))
    try {
      const result = buildReviewAppBundle({
        repoRoot: REPO_ROOT,
        outDir: tmpOut
      })
      assert.equal(result.flowCount, 11)
      assert.ok(existsSync(result.indexHtmlPath))
      assert.ok(existsSync(join(tmpOut, "catalog.json")))
      assert.ok(existsSync(join(tmpOut, "verification-matrix.json")))

      const html = readFileSync(result.indexHtmlPath, "utf8")
      assert.ok(html.includes("Smithers Release Review Studio"))
      assert.ok(html.includes("window.__SMITHERS_REVIEW_DATA__ ="))
      assert.ok(html.includes("ci-inventory-apply"))
      assert.ok(html.includes("TinyCloud SDK"))

      if (result.demoCount > 0) {
        assert.ok(result.copiedMediaFiles >= result.demoCount * 4)
        assert.ok(existsSync(join(tmpOut, "media/ci-inventory/ci-inventory.mp4")))
        assert.ok(existsSync(join(tmpOut, "media/ci-cli-walkthrough/ci-cli-walkthrough.mp4")))
      }
    } finally {
      rmSync(tmpOut, { recursive: true, force: true })
    }
  })

  it("keeps flow badges in their cards and restores keyboard focus after rendering", async t => {
    const tmpOut = mkdtempSync(join(tmpdir(), "smithers-review-keyboard-"))
    t.after(() => rmSync(tmpOut, { recursive: true, force: true }))
    const { indexHtmlPath } = buildReviewAppBundle({ repoRoot: REPO_ROOT, outDir: tmpOut })
    const browser = await chromium.launch()
    t.after(() => browser.close())
    const page = await browser.newPage({ reducedMotion: "reduce" })
    await page.route(/^https?:/, route => route.abort())
    await page.goto(pathToFileURL(indexHtmlPath).href)
    for (const width of [320, 390, 768, 1024, 1440]) {
      await page.setViewportSize({ width, height: 800 })
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width)
      const rows = page.locator(".flow-card-meta")
      assert.ok(await rows.count() > 0)
      assert.ok(await rows.evaluateAll(els => els.every(el => el.scrollWidth <= el.clientWidth)))
    }
    // Recordings can be shared across flows. Only the activated card should be selected.
    const recordings = page.locator(".quick-video-btn")
    for (const button of await recordings.all()) {
      await button.press("Enter")
      assert.equal(await page.locator('.quick-video-btn[aria-pressed="true"]').count(), 1)
      assert.ok(await button.evaluate(el => el.matches(':focus-visible[aria-pressed="true"]')))
    }
    for (const selector of [".flow-card", ".pillar-rollup-card"]) {
      const button = page.locator(selector).nth(1)
      await button.press("Space")
      assert.equal(await button.getAttribute("aria-pressed"), "true")
      assert.ok(await button.evaluate(el => el.matches(":focus-visible") && getComputedStyle(el).outlineStyle === "solid"))
    }
  })

  it("maps Worker routes to R2 keys cleanly and serves GET/HEAD/404/405", async () => {
    assert.equal(resolveR2ObjectKey("/"), "release-review/latest/review-app/index.html")
    assert.equal(resolveR2ObjectKey("/catalog.json"), "release-review/latest/catalog.json")
    assert.equal(
      resolveR2ObjectKey("/media/ci-inventory/ci-inventory.mp4"),
      "release-review/latest/demos/ci-inventory/ci-inventory.mp4"
    )

    const env: ReviewWorkerEnv = {
      R2_PREFIX: "release-review",
      RELEASE_DEMOS: {
        async get(key) {
          if (key === "release-review/latest/catalog.json") {
            const bytes = new TextEncoder().encode("{\"totalDemos\":2}")
            return {
              body: new ReadableStream({
                start(controller) {
                  controller.enqueue(bytes)
                  controller.close()
                }
              }),
              size: bytes.byteLength,
              etag: "etag-123"
            }
          }
          return null
        }
      }
    }

    const okRes = await worker.fetch(new Request("https://demos.smithers.sh/catalog.json"), env)
    assert.equal(okRes.status, 200)
    assert.equal(okRes.headers.get("Content-Type"), "application/json; charset=utf-8")
    assert.equal(await okRes.text(), "{\"totalDemos\":2}")

    const headRes = await worker.fetch(new Request("https://demos.smithers.sh/catalog.json", { method: "HEAD" }), env)
    assert.equal(headRes.status, 200)
    assert.equal(await headRes.text(), "")

    const notFound = await worker.fetch(new Request("https://demos.smithers.sh/missing.mp4"), env)
    assert.equal(notFound.status, 404)

    const methodNotAllowed = await worker.fetch(
      new Request("https://demos.smithers.sh/catalog.json", { method: "POST" }),
      env
    )
    assert.equal(methodNotAllowed.status, 405)
  })

  it("constructs Alchemy config and Smithers target builders cleanly", () => {
    const alchemy = createReleaseReviewAlchemyConfig({
      R2_BUCKET_NAME: "custom-bucket",
      R2_PREFIX: "v1"
    })
    assert.equal(alchemy.bucketName, "custom-bucket")
    assert.equal(alchemy.prefix, "v1")
    assert.equal(alchemy.workerEntry, "demos/review-app/worker.ts")

    const matrixTarget = SmithersVerificationMatrix()
    const r2Target = SmithersR2Manifest({ verificationMatrix: matrixTarget })
    const appTarget = SmithersReviewApp({ verificationMatrix: matrixTarget, r2Manifest: r2Target })
    assert.ok(matrixTarget)
    assert.ok(r2Target)
    assert.ok(appTarget)
  })
})
