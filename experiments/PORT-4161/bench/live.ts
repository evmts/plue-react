// node bench/live.ts --url=https://github.com/<owner>/<name>.git --repo=<bare clone holding both commits> --from=<sha> --to=<sha>
// A snapshot from a real public server through the package's GitProxy, with no credential, checked against local git.
import * as Effect from "effect/Effect"
import { FetchHttpClient, HttpServerRequest, HttpServerResponse } from "effect/http"
import * as Layer from "effect/Layer"
import * as Logger from "effect/Logger"
import { parseArgs } from "node:util"
import { GitProxy } from "../../../packages/effect-code-storage/src/index.ts"
import { type Remote, Snapshot } from "../src/snapshot.ts"
import { git } from "./provider.ts"

const { values } = parseArgs({
  options: {
    url: { type: "string" },
    repo: { type: "string" },
    from: { type: "string" },
    to: { type: "string" }
  }
})
const { from, repo, to, url } = values
if (!url || !repo || !from || !to) throw new Error("--url, --repo, --from and --to are required")
const remote: Remote = {
  url: "http://forge.test/repo",
  fetch: (target, init) =>
    Effect.runPromise(
      GitProxy.uploadPack(HttpServerRequest.fromWeb(new Request(target, init)), { url }).pipe(
        Effect.map((answer) => HttpServerResponse.toWeb(answer)),
        Effect.provide(Layer.merge(FetchHttpClient.layer, Logger.layer([])))
      )
    )
}
const check = (snapshot: Snapshot): string => {
  const rows = git(repo, "ls-tree", "-r", "-z", snapshot.commit).toString().split("\0").slice(0, -1)
    .filter((row) => !row.startsWith("160000"))
  const ours = snapshot.files.map(({ id, mode, path }) => `${mode} blob ${id}\t${path}`)
  if (JSON.stringify(ours) !== JSON.stringify(rows)) throw new Error("the snapshot differs from git")
  return `${ours.length} files, same as git`
}
let start = performance.now()
const lap = () => {
  const ms = Math.round(performance.now() - start)
  start = performance.now()
  return ms
}
const first = await Snapshot.clone(remote, from)
console.log({ clone: from, ms: lap(), packBytes: first.packBytes, result: check(first) })
lap()
const second = await first.update(remote, to)
console.log({ update: to, ms: lap(), packBytes: second.packBytes, result: check(second) })
