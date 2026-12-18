import { createHash, createHmac } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { basename, extname, join, relative, resolve } from "node:path"
import type { DemoCatalog } from "./schema.ts"

/**
 * Alchemy / Cloudflare R2 configuration for publishing release demos and the
 * 6-pillar verification index. Never depends on Wrangler.
 *
 * @since 1.0.0
 */
export interface R2PublishConfig {
  readonly bucketName: string
  readonly prefix: string
  readonly publicBaseUrl: string
  readonly accountId?: string
  readonly accessKeyId?: string
  readonly secretAccessKey?: string
  readonly endpoint?: string
  readonly region: string
  readonly dryRun: boolean
  readonly includeReviewApp: boolean
}

/**
 * Single deterministic upload object in an {@link R2PublishManifest}.
 *
 * @since 1.0.0
 */
export interface R2UploadObject {
  readonly id: string
  readonly kind: "catalog" | "verification-matrix" | "demo-artifact" | "review-app"
  readonly demoId?: string
  readonly localPath: string
  readonly sha256: string
  readonly sizeBytes: number
  readonly contentType: string
  readonly cacheControl: string
  readonly immutableKey: string
  readonly latestKey: string
  readonly commitKey: string
  readonly publicImmutableUrl: string
  readonly publicLatestUrl: string
  readonly signedGetUrl?: string
  readonly action: "dry-run" | "uploaded" | "skipped-unchanged"
}

/**
 * Output manifest (`r2-manifest.json`) describing every planned or executed R2
 * upload, its content-addressed key, and public/signed URL index.
 *
 * @since 1.0.0
 */
export interface R2PublishManifest {
  readonly schemaVersion: 1
  readonly mode: "dry-run" | "live"
  readonly generatedAt: string
  readonly gitSha: string
  readonly bucketName: string
  readonly prefix: string
  readonly endpoint: string
  readonly publicBaseUrl: string
  readonly alchemyResource: {
    readonly stack: string
    readonly resourceType: "Cloudflare.R2.Bucket"
    readonly resourceId: string
    readonly bucketName: string
  }
  readonly totals: {
    readonly objectCount: number
    readonly totalBytes: number
    readonly demoCount: number
  }
  readonly indexUrls: {
    readonly catalogLatest: string
    readonly verificationMatrixLatest: string
    readonly reviewAppLatest: string
  }
  readonly objects: ReadonlyArray<R2UploadObject>
}

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".json": "application/json; charset=utf-8",
  ".mp4": "video/mp4",
  ".gif": "image/gif",
  ".vtt": "text/vtt; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".txt": "text/plain; charset=utf-8"
}

/**
 * Resolves the MIME Content-Type for a demo or Review App artifact path.
 *
 * @since 1.0.0
 */
export const detectContentType = (filePath: string): string =>
  MIME_BY_EXT[extname(filePath).toLowerCase()] ?? "application/octet-stream"

const sha256Hex = (data: Buffer | string): string => createHash("sha256").update(data).digest("hex")

const hmacSha256 = (key: Buffer | string, data: string): Buffer => createHmac("sha256", key).update(data).digest()

const encodeRfc3986 = (segment: string): string =>
  encodeURIComponent(segment).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)

const encodeS3Key = (key: string): string => key.split("/").map(encodeRfc3986).join("/")

const formatAmzDates = (now: Date): { readonly amzDate: string; readonly dateStamp: string } => {
  const iso = now.toISOString().replace(/[:-]|\.\d{3}/g, "")
  return { amzDate: iso, dateStamp: iso.slice(0, 8) }
}

const deriveSigningKey = (secretAccessKey: string, dateStamp: string, region: string, service = "s3"): Buffer => {
  const kDate = hmacSha256(`AWS4${secretAccessKey}`, dateStamp)
  const kRegion = hmacSha256(kDate, region)
  const kService = hmacSha256(kRegion, service)
  return hmacSha256(kService, "aws4_request")
}

/**
 * Computes AWS Signature Version 4 headers for Cloudflare R2 S3-compatible API
 * requests (`PUT` / `HEAD`) with zero external SDK dependencies.
 *
 * @since 1.0.0
 */
export const signR2RequestHeaders = (options: {
  readonly method: "PUT" | "HEAD" | "GET"
  readonly endpoint: string
  readonly bucketName: string
  readonly key: string
  readonly accessKeyId: string
  readonly secretAccessKey: string
  readonly region: string
  readonly payloadHash: string
  readonly contentType?: string
  readonly cacheControl?: string
  readonly now?: Date
}): { readonly url: string; readonly headers: Readonly<Record<string, string>> } => {
  const now = options.now ?? new Date()
  const { amzDate, dateStamp } = formatAmzDates(now)
  const parsedEndpoint = new URL(options.endpoint)
  const canonicalUri = `/${encodeRfc3986(options.bucketName)}/${encodeS3Key(options.key)}`
  const host = parsedEndpoint.host

  const headerPairs: Array<readonly [string, string]> = [
    ["host", host],
    ["x-amz-content-sha256", options.payloadHash],
    ["x-amz-date", amzDate]
  ]
  if (options.contentType) {
    headerPairs.push(["content-type", options.contentType])
  }
  if (options.cacheControl) {
    headerPairs.push(["cache-control", options.cacheControl])
  }
  headerPairs.sort(([a], [b]) => a.localeCompare(b))

  const canonicalHeaders = headerPairs.map(([k, v]) => `${k}:${v.trim()}\n`).join("")
  const signedHeaders = headerPairs.map(([k]) => k).join(";")
  const canonicalRequest = [
    options.method,
    canonicalUri,
    "",
    canonicalHeaders,
    signedHeaders,
    options.payloadHash
  ].join("\n")

  const credentialScope = `${dateStamp}/${options.region}/s3/aws4_request`
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, credentialScope, sha256Hex(canonicalRequest)].join("\n")
  const signingKey = deriveSigningKey(options.secretAccessKey, dateStamp, options.region)
  const signature = hmacSha256(signingKey, stringToSign).toString("hex")
  const authorization =
    `AWS4-HMAC-SHA256 Credential=${options.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`

  const headers: Record<string, string> = {
    Authorization: authorization,
    "x-amz-content-sha256": options.payloadHash,
    "x-amz-date": amzDate
  }
  if (options.contentType) headers["Content-Type"] = options.contentType
  if (options.cacheControl) headers["Cache-Control"] = options.cacheControl

  return {
    url: `${parsedEndpoint.origin}${canonicalUri}`,
    headers
  }
}

/**
 * Generates an S3v4 presigned GET URL for private R2 buckets.
 *
 * @since 1.0.0
 */
export const createR2PresignedGetUrl = (options: {
  readonly endpoint: string
  readonly bucketName: string
  readonly key: string
  readonly accessKeyId: string
  readonly secretAccessKey: string
  readonly region: string
  readonly expiresSeconds?: number
  readonly now?: Date
}): string => {
  const now = options.now ?? new Date()
  const { amzDate, dateStamp } = formatAmzDates(now)
  const parsedEndpoint = new URL(options.endpoint)
  const canonicalUri = `/${encodeRfc3986(options.bucketName)}/${encodeS3Key(options.key)}`
  const credentialScope = `${dateStamp}/${options.region}/s3/aws4_request`
  const expires = String(options.expiresSeconds ?? 3600)

  const queryParams: Array<readonly [string, string]> = [
    ["X-Amz-Algorithm", "AWS4-HMAC-SHA256"],
    ["X-Amz-Credential", `${options.accessKeyId}/${credentialScope}`],
    ["X-Amz-Date", amzDate],
    ["X-Amz-Expires", expires],
    ["X-Amz-SignedHeaders", "host"]
  ]
  queryParams.sort(([a], [b]) => a.localeCompare(b))

  const canonicalQuery = queryParams.map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`).join("&")
  const canonicalRequest = [
    "GET",
    canonicalUri,
    canonicalQuery,
    `host:${parsedEndpoint.host}\n`,
    "host",
    "UNSIGNED-PAYLOAD"
  ]
    .join("\n")
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, credentialScope, sha256Hex(canonicalRequest)].join("\n")
  const signingKey = deriveSigningKey(options.secretAccessKey, dateStamp, options.region)
  const signature = hmacSha256(signingKey, stringToSign).toString("hex")
  return `${parsedEndpoint.origin}${canonicalUri}?${canonicalQuery}&X-Amz-Signature=${signature}`
}

const joinUrl = (base: string, key: string): string => `${base.replace(/\/+$/, "")}/${key.replace(/^\/+/, "")}`

const joinPrefix = (prefix: string, path: string): string => {
  const cleanPrefix = prefix.replace(/^\/+|\/+$/g, "")
  const cleanPath = path.replace(/^\/+/, "")
  return cleanPrefix.length > 0 ? `${cleanPrefix}/${cleanPath}` : cleanPath
}

const walkFiles = (rootDir: string): ReadonlyArray<string> => {
  if (!existsSync(rootDir)) return []
  const files: Array<string> = []
  const visit = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) visit(full)
      else if (entry.isFile()) files.push(full)
    }
  }
  visit(rootDir)
  return files.sort()
}

interface CandidateArtifact {
  readonly id: string
  readonly kind: R2UploadObject["kind"]
  readonly demoId?: string
  readonly absPath: string
  readonly relPath: string
  readonly latestSubpath: string
}

const collectPublishArtifacts = (repoRoot: string, includeReviewApp: boolean): {
  readonly gitSha: string
  readonly demoCount: number
  readonly artifacts: ReadonlyArray<CandidateArtifact>
} => {
  const artifacts: Array<CandidateArtifact> = []
  let gitSha = "unknown"
  let demoCount = 0

  const catalogAbs = resolve(repoRoot, "demos/out/catalog.json")
  if (existsSync(catalogAbs)) {
    artifacts.push({
      id: "catalog.json",
      kind: "catalog",
      absPath: catalogAbs,
      relPath: "demos/out/catalog.json",
      latestSubpath: "catalog.json"
    })
    try {
      const catalog = JSON.parse(readFileSync(catalogAbs, "utf8")) as DemoCatalog
      gitSha = catalog.gitSha || gitSha
      demoCount = catalog.demos.length
      for (const demo of catalog.demos) {
        const demoFiles: ReadonlyArray<readonly [string, string]> = [
          [demo.artifacts.mp4, `demos/${demo.id}/${basename(demo.artifacts.mp4)}`],
          [demo.artifacts.gif, `demos/${demo.id}/${basename(demo.artifacts.gif)}`],
          [demo.artifacts.vtt, `demos/${demo.id}/${basename(demo.artifacts.vtt)}`],
          [demo.artifacts.posterPng, `demos/${demo.id}/${basename(demo.artifacts.posterPng)}`],
          [`demos/out/${demo.id}/manifest.json`, `demos/${demo.id}/manifest.json`]
        ]
        for (const [relFile, subPath] of demoFiles) {
          const absFile = resolve(repoRoot, relFile)
          if (existsSync(absFile)) {
            artifacts.push({
              id: `${demo.id}/${basename(absFile)}`,
              kind: "demo-artifact",
              demoId: demo.id,
              absPath: absFile,
              relPath: relFile,
              latestSubpath: subPath
            })
          }
        }
      }
    } catch {
      // Malformed catalog handled cleanly
    }
  }

  const matrixAbs = resolve(repoRoot, "demos/verification-matrix.json")
  if (existsSync(matrixAbs)) {
    artifacts.push({
      id: "verification-matrix.json",
      kind: "verification-matrix",
      absPath: matrixAbs,
      relPath: "demos/verification-matrix.json",
      latestSubpath: "verification-matrix.json"
    })
    if (gitSha === "unknown") {
      try {
        const matrix = JSON.parse(readFileSync(matrixAbs, "utf8")) as { readonly gitSha?: string }
        if (matrix.gitSha) gitSha = matrix.gitSha
      } catch {
        // Ignore
      }
    }
  }

  if (includeReviewApp) {
    const reviewDist = resolve(repoRoot, "demos/out/review-app")
    for (const absFile of walkFiles(reviewDist)) {
      const relToDist = relative(reviewDist, absFile).replaceAll("\\", "/")
      // Avoid duplicating media already uploaded under demos/<id>/
      if (relToDist.startsWith("media/")) continue
      artifacts.push({
        id: `review-app/${relToDist}`,
        kind: "review-app",
        absPath: absFile,
        relPath: relative(repoRoot, absFile).replaceAll("\\", "/"),
        latestSubpath: `review-app/${relToDist}`
      })
    }
  }

  return { gitSha, demoCount, artifacts }
}

/**
 * Builds the deterministic R2 upload plan (and executes real S3v4 `PUT`
 * uploads when `dryRun: false` and R2 credentials are supplied).
 *
 * @since 1.0.0
 */
export const syncDemosToR2 = async (options: {
  readonly repoRoot: string
  readonly config: R2PublishConfig
  readonly now?: Date
  readonly fetchImpl?: typeof fetch
}): Promise<R2PublishManifest> => {
  const { repoRoot, config } = options
  const now = options.now ?? new Date()
  const fetchFn = options.fetchImpl ?? fetch
  const endpoint = config.endpoint ??
    (config.accountId
      ? `https://${config.accountId}.r2.cloudflarestorage.com`
      : "https://<R2_ACCOUNT_ID>.r2.cloudflarestorage.com")

  if (!config.dryRun) {
    if (!config.accountId || !config.accessKeyId || !config.secretAccessKey) {
      throw new Error(
        "Live R2 publish requires R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, and R2_SECRET_ACCESS_KEY (or pass --dry-run to emit r2-manifest.json safely without live credentials)."
      )
    }
  }

  const { gitSha, demoCount, artifacts } = collectPublishArtifacts(repoRoot, config.includeReviewApp)
  const shortSha = gitSha === "unknown" ? "uncommitted" : gitSha.slice(0, 12)

  const objects: Array<R2UploadObject> = []
  let totalBytes = 0

  for (const item of artifacts) {
    const bytes = readFileSync(item.absPath)
    const sizeBytes = statSync(item.absPath).size
    totalBytes += sizeBytes
    const hash = sha256Hex(bytes)
    const contentType = detectContentType(item.absPath)
    const fileName = basename(item.absPath)

    const immutableKey = joinPrefix(config.prefix, `cas/sha256/${hash}/${fileName}`)
    const latestKey = joinPrefix(config.prefix, `latest/${item.latestSubpath}`)
    const commitKey = joinPrefix(config.prefix, `commits/${shortSha}/${item.latestSubpath}`)
    const isMutableIndex = item.kind === "catalog" || item.kind === "verification-matrix" ||
      fileName === "index.html"
    const cacheControl = isMutableIndex
      ? "public, max-age=60, must-revalidate"
      : "public, max-age=31536000, immutable"

    let action: R2UploadObject["action"] = "dry-run"
    if (!config.dryRun && config.accessKeyId && config.secretAccessKey) {
      // 1. Upload immutable content-addressed blob if not already present (HEAD dedupe)
      const headReq = signR2RequestHeaders({
        method: "HEAD",
        endpoint,
        bucketName: config.bucketName,
        key: immutableKey,
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
        region: config.region,
        payloadHash: sha256Hex(""),
        now
      })
      const headResp = await fetchFn(headReq.url, { method: "HEAD", headers: headReq.headers })
      if (headResp.ok) {
        action = "skipped-unchanged"
      } else {
        const putImmutable = signR2RequestHeaders({
          method: "PUT",
          endpoint,
          bucketName: config.bucketName,
          key: immutableKey,
          accessKeyId: config.accessKeyId,
          secretAccessKey: config.secretAccessKey,
          region: config.region,
          payloadHash: hash,
          contentType,
          cacheControl: "public, max-age=31536000, immutable",
          now
        })
        const putResp = await fetchFn(putImmutable.url, {
          method: "PUT",
          headers: putImmutable.headers,
          body: bytes
        })
        if (!putResp.ok) {
          throw new Error(`R2 PUT failed (${putResp.status}) for ${immutableKey}`)
        }
        action = "uploaded"
      }

      // 2. Update latest pointer & commit-pinned pointer
      for (const pointerKey of [latestKey, commitKey]) {
        const putPtr = signR2RequestHeaders({
          method: "PUT",
          endpoint,
          bucketName: config.bucketName,
          key: pointerKey,
          accessKeyId: config.accessKeyId,
          secretAccessKey: config.secretAccessKey,
          region: config.region,
          payloadHash: hash,
          contentType,
          cacheControl,
          now
        })
        const ptrResp = await fetchFn(putPtr.url, {
          method: "PUT",
          headers: putPtr.headers,
          body: bytes
        })
        if (!ptrResp.ok) {
          throw new Error(`R2 PUT failed (${ptrResp.status}) for ${pointerKey}`)
        }
      }
    }

    const signedGetUrl = config.accessKeyId && config.secretAccessKey
      ? createR2PresignedGetUrl({
        endpoint,
        bucketName: config.bucketName,
        key: immutableKey,
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
        region: config.region,
        now
      })
      : undefined

    objects.push({
      id: item.id,
      kind: item.kind,
      ...(item.demoId ? { demoId: item.demoId } : {}),
      localPath: item.relPath,
      sha256: hash,
      sizeBytes,
      contentType,
      cacheControl,
      immutableKey,
      latestKey,
      commitKey,
      publicImmutableUrl: joinUrl(config.publicBaseUrl, immutableKey),
      publicLatestUrl: joinUrl(config.publicBaseUrl, latestKey),
      ...(signedGetUrl ? { signedGetUrl } : {}),
      action
    })
  }

  return {
    schemaVersion: 1,
    mode: config.dryRun ? "dry-run" : "live",
    generatedAt: now.toISOString(),
    gitSha,
    bucketName: config.bucketName,
    prefix: config.prefix,
    endpoint,
    publicBaseUrl: config.publicBaseUrl,
    alchemyResource: {
      stack: "smithers-release-review",
      resourceType: "Cloudflare.R2.Bucket",
      resourceId: "ReleaseDemosBucket",
      bucketName: config.bucketName
    },
    totals: {
      objectCount: objects.length,
      totalBytes,
      demoCount
    },
    indexUrls: {
      catalogLatest: joinUrl(config.publicBaseUrl, joinPrefix(config.prefix, "latest/catalog.json")),
      verificationMatrixLatest: joinUrl(
        config.publicBaseUrl,
        joinPrefix(config.prefix, "latest/verification-matrix.json")
      ),
      reviewAppLatest: joinUrl(config.publicBaseUrl, joinPrefix(config.prefix, "latest/review-app/index.html"))
    },
    objects
  }
}

const resolveRepoRoot = (): string => resolve(import.meta.dirname, "../..")

const parseFlagValue = (argv: ReadonlyArray<string>, flag: string): string | undefined => {
  const idx = argv.indexOf(flag)
  return idx >= 0 ? argv[idx + 1] : undefined
}

const isEntrypoint = process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(import.meta.filename)

if (isEntrypoint) {
  const argv = process.argv.slice(2)
  const repoRoot = resolveRepoRoot()
  const dryRun = argv.includes("--dry-run") || !process.env["R2_ACCESS_KEY_ID"]
  const includeReviewApp = !argv.includes("--no-review-app")
  const bucketName = parseFlagValue(argv, "--bucket") ?? process.env["R2_BUCKET_NAME"] ?? "smithers-release-demos"
  const prefix = parseFlagValue(argv, "--prefix") ?? process.env["R2_PREFIX"] ?? "release-review"
  const publicBaseUrl = parseFlagValue(argv, "--public-base-url") ??
    process.env["R2_PUBLIC_BASE_URL"] ??
    `https://demos.smithers.sh`
  const outPath = resolve(repoRoot, parseFlagValue(argv, "--out") ?? "demos/out/r2-manifest.json")

  const manifest = await syncDemosToR2({
    repoRoot,
    config: {
      bucketName,
      prefix,
      publicBaseUrl,
      accountId: process.env["R2_ACCOUNT_ID"],
      accessKeyId: process.env["R2_ACCESS_KEY_ID"],
      secretAccessKey: process.env["R2_SECRET_ACCESS_KEY"],
      endpoint: process.env["R2_ENDPOINT"],
      region: process.env["R2_REGION"] ?? "auto",
      dryRun,
      includeReviewApp
    }
  })

  mkdirSync(resolve(outPath, ".."), { recursive: true })
  writeFileSync(outPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8")
  process.stdout.write(
    `[smithers-r2] ${manifest.mode}: ${manifest.totals.objectCount} objects ` +
      `(${(manifest.totals.totalBytes / (1024 * 1024)).toFixed(2)} MB) -> ${outPath}\n`
  )
}
