import { createReadStream, existsSync, statSync } from "node:fs"
import { createServer } from "node:http"
import { extname, normalize, resolve } from "node:path"
import { detectContentType } from "../harness/r2-sync.ts"

const resolveRepoRoot = (): string => resolve(import.meta.dirname, "../..")

const parseFlagValue = (argv: ReadonlyArray<string>, flag: string): string | undefined => {
  const idx = argv.indexOf(flag)
  return idx >= 0 ? argv[idx + 1] : undefined
}

/**
 * Starts a lightweight local static server with HTTP Range support so narrated
 * MP4 videos seek instantaneously during local Release Review sessions.
 *
 * @since 1.0.0
 */
export const startReviewAppServer = (options: {
  readonly rootDir: string
  readonly port: number
  readonly host?: string
}) => {
  const host = options.host ?? "127.0.0.1"
  const rootAbs = resolve(options.rootDir)

  const server = createServer((req, res) => {
    const rawUrl = req.url ?? "/"
    const pathname = decodeURIComponent(rawUrl.split("?")[0] ?? "/")
    const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "")
    const candidate = resolve(rootAbs, normalize(rel))

    if (!candidate.startsWith(rootAbs) || !existsSync(candidate) || statSync(candidate).isDirectory()) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" })
      res.end("Not found")
      return
    }

    const stat = statSync(candidate)
    const contentType = detectContentType(candidate)
    const rangeHeader = req.headers.range

    if (rangeHeader && extname(candidate).toLowerCase() === ".mp4") {
      const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader)
      if (match) {
        const start = match[1] ? Number.parseInt(match[1], 10) : 0
        const end = match[2] ? Math.min(Number.parseInt(match[2], 10), stat.size - 1) : stat.size - 1
        if (start <= end && start < stat.size) {
          res.writeHead(206, {
            "Content-Range": `bytes ${start}-${end}/${stat.size}`,
            "Accept-Ranges": "bytes",
            "Content-Length": String(end - start + 1),
            "Content-Type": contentType
          })
          createReadStream(candidate, { start, end }).pipe(res)
          return
        }
      }
    }

    res.writeHead(200, {
      "Content-Length": String(stat.size),
      "Accept-Ranges": "bytes",
      "Content-Type": contentType
    })
    createReadStream(candidate).pipe(res)
  })

  server.listen(options.port, host)
  return server
}

const isEntrypoint = process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(import.meta.filename)

if (isEntrypoint) {
  const argv = process.argv.slice(2)
  const repoRoot = resolveRepoRoot()
  const rootDir = resolve(repoRoot, parseFlagValue(argv, "--dir") ?? "demos/out/review-app")
  const port = Number.parseInt(parseFlagValue(argv, "--port") ?? "4178", 10)
  startReviewAppServer({ rootDir, port })
  process.stdout.write(`[smithers-review-app] serving ${rootDir} at http://127.0.0.1:${port}/\n`)
}
