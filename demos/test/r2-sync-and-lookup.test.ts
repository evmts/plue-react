import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { describe, it } from "node:test"
import { formatLookupText, lookupFlows } from "../harness/lookup.ts"
import { createR2PresignedGetUrl, detectContentType, signR2RequestHeaders, syncDemosToR2 } from "../harness/r2-sync.ts"
import { generateVerificationMatrix } from "../harness/verification-matrix.ts"

const REPO_ROOT = resolve(import.meta.dirname, "../..")

describe("Cloudflare R2 publisher and agent lookup CLI", () => {
  it("detects canonical MIME types for demo and review-app assets", () => {
    assert.equal(detectContentType("demo.mp4"), "video/mp4")
    assert.equal(detectContentType("demo.gif"), "image/gif")
    assert.equal(detectContentType("demo.vtt"), "text/vtt; charset=utf-8")
    assert.equal(detectContentType("poster.png"), "image/png")
    assert.equal(detectContentType("catalog.json"), "application/json; charset=utf-8")
    assert.equal(detectContentType("index.html"), "text/html; charset=utf-8")
  })

  it("signs S3v4 headers and presigned GET URLs deterministically", () => {
    const fixedDate = new Date("2026-12-18T02:00:00.000Z")
    const signed = signR2RequestHeaders({
      method: "PUT",
      endpoint: "https://acct123.r2.cloudflarestorage.com",
      bucketName: "smithers-release-demos",
      key: "release-review/latest/catalog.json",
      accessKeyId: "AKIA_TEST",
      secretAccessKey: "SECRET_TEST",
      region: "auto",
      payloadHash: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      contentType: "application/json; charset=utf-8",
      cacheControl: "public, max-age=60, must-revalidate",
      now: fixedDate
    })

    assert.equal(
      signed.url,
      "https://acct123.r2.cloudflarestorage.com/smithers-release-demos/release-review/latest/catalog.json"
    )
    assert.ok(
      signed.headers["Authorization"]?.startsWith("AWS4-HMAC-SHA256 Credential=AKIA_TEST/20261218/auto/s3/aws4_request")
    )
    assert.equal(signed.headers["x-amz-date"], "20261218T020000Z")

    const presigned = createR2PresignedGetUrl({
      endpoint: "https://acct123.r2.cloudflarestorage.com",
      bucketName: "smithers-release-demos",
      key: "release-review/cas/sha256/abc/demo.mp4",
      accessKeyId: "AKIA_TEST",
      secretAccessKey: "SECRET_TEST",
      region: "auto",
      expiresSeconds: 900,
      now: fixedDate
    })
    assert.ok(presigned.includes("X-Amz-Algorithm=AWS4-HMAC-SHA256"))
    assert.ok(presigned.includes("X-Amz-Expires=900"))
    assert.ok(presigned.includes("X-Amz-Signature="))
  })

  it("emits a deterministic dry-run r2-manifest with content-addressed keys and Alchemy metadata", async () => {
    const manifest = await syncDemosToR2({
      repoRoot: REPO_ROOT,
      config: {
        bucketName: "smithers-release-demos",
        prefix: "release-review",
        publicBaseUrl: "https://demos.smithers.sh",
        region: "auto",
        dryRun: true,
        includeReviewApp: false
      }
    })

    assert.equal(manifest.mode, "dry-run")
    assert.equal(manifest.alchemyResource.resourceType, "Cloudflare.R2.Bucket")
    assert.ok(manifest.objects.length >= 1)
    for (const obj of manifest.objects) {
      assert.equal(obj.action, "dry-run")
      assert.match(obj.sha256, /^[0-9a-f]{64}$/)
      assert.ok(obj.immutableKey.includes(`cas/sha256/${obj.sha256}/`))
      assert.ok(obj.publicLatestUrl.startsWith("https://demos.smithers.sh/release-review/latest/"))
    }
  })

  it("refuses live publish when credentials are missing and deduplicates via HEAD when mocked", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "smithers-r2-test-"))
    try {
      mkdirSync(join(tmp, "demos/out"), { recursive: true })
      writeFileSync(join(tmp, "demos/verification-matrix.json"), JSON.stringify({ gitSha: "abc123456789" }))

      await assert.rejects(
        () =>
          syncDemosToR2({
            repoRoot: tmp,
            config: {
              bucketName: "test-bucket",
              prefix: "p",
              publicBaseUrl: "https://demos.example.com",
              region: "auto",
              dryRun: false,
              includeReviewApp: false
            }
          }),
        /requires R2_ACCOUNT_ID/
      )

      const calls: Array<{ readonly method: string; readonly url: string }> = []
      const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
        const method = init?.method ?? "GET"
        calls.push({ method, url })
        // Simulate immutable blob already existing (HEAD 200 -> skipped-unchanged)
        if (method === "HEAD") return new Response(null, { status: 200 })
        return new Response(null, { status: 200 })
      }) as typeof fetch

      const liveManifest = await syncDemosToR2({
        repoRoot: tmp,
        config: {
          bucketName: "test-bucket",
          prefix: "p",
          publicBaseUrl: "https://demos.example.com",
          accountId: "acct",
          accessKeyId: "key",
          secretAccessKey: "secret",
          region: "auto",
          dryRun: false,
          includeReviewApp: false
        },
        fetchImpl: mockFetch
      })

      assert.equal(liveManifest.mode, "live")
      assert.equal(liveManifest.objects.length, 1)
      assert.equal(liveManifest.objects[0]?.action, "skipped-unchanged")
      assert.ok(liveManifest.objects[0]?.signedGetUrl?.includes("X-Amz-Signature="))
      assert.equal(calls.filter((c) => c.method === "HEAD").length, 1)
      assert.equal(calls.filter((c) => c.method === "PUT").length, 2)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it("looks up flows by exact id, demo id, and keyword with R2 URLs and text summary", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "smithers-lookup-test-"))
    try {
      const catalogPath = join(tmp, "catalog.json")
      writeFileSync(
        catalogPath,
        JSON.stringify({
          schemaVersion: 1,
          generatedAt: "2026-12-18T00:00:00.000Z",
          gitSha: "deadbeef",
          demos: [
            {
              schemaVersion: 1,
              id: "ci-cli-walkthrough",
              title: "Smithers CI CLI Code Walkthrough",
              summary: "Walkthrough of smithers-ci CLI",
              lane: "ci",
              category: "code-walkthrough",
              adapter: "code-walkthrough",
              featureSrcs: ["packages/ci/bin/smithers-ci.mjs"],
              narration: [],
              artifacts: {
                mp4: "demos/out/ci-cli-walkthrough/ci-cli-walkthrough.mp4",
                gif: "demos/out/ci-cli-walkthrough/ci-cli-walkthrough.gif",
                vtt: "demos/out/ci-cli-walkthrough/ci-cli-walkthrough.vtt",
                posterPng: "demos/out/ci-cli-walkthrough/ci-cli-walkthrough.poster.png"
              },
              durationSeconds: 30,
              resolution: { width: 1920, height: 1080 },
              fps: 30,
              streams: { videoCodec: "h264", audioCodec: "aac", hasAudio: true, sampleRateHz: 48000 },
              generatedAt: "2026-12-18T00:00:00.000Z",
              gitSha: "deadbeef",
              contentHash: "0000000000000000"
            }
          ]
        })
      )
      const matrix = generateVerificationMatrix({ repoRoot: REPO_ROOT, catalogPath })
      const r2Manifest = await syncDemosToR2({
        repoRoot: REPO_ROOT,
        config: {
          bucketName: "smithers-release-demos",
          prefix: "release-review",
          publicBaseUrl: "https://demos.smithers.sh",
          region: "auto",
          dryRun: true,
          includeReviewApp: false
        }
      })

      const byDemo = lookupFlows({ query: "ci-cli-walkthrough", matrix, r2Manifest })
      assert.equal(byDemo.totalMatches, 1)
      assert.equal(byDemo.matches[0]?.flowId, "ci-inventory-apply")
      const text = formatLookupText(byDemo)
      assert.ok(text.includes("ci-inventory-apply"))
      assert.ok(text.includes("A:PASS"))

      const byStripe = lookupFlows({ query: "stripe", matrix, r2Manifest })
      assert.ok(byStripe.totalMatches >= 1)
      assert.ok(byStripe.matches.some((m) => m.flowId === "billing-stripe-ledger"))

      const all = lookupFlows({ query: "all", matrix, r2Manifest })
      assert.equal(all.totalMatches, 11)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
