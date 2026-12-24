// `smithers-ci` as a process whose work stops before it has an exit code of its own, for Stopped.test.ts.
// Usage: stopped.mjs <how> <marker or name> [smithers-ci arguments]. Same program, same host as the bin.
import { chmodSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

process.env.VIBELANG_PROJECT = new URL("../../tsconfig.test.json", import.meta.url).pathname
await import("vibelang/register")
const { run } = await import("../../src/cli/main.vibe")
const { listenTo } = await import("../../src/cli/Signals.ts")
const { readingSilently, replayingWith, stoppingParts } = await import("./stopped.vibe")
const [how, given, ...args] = process.argv.slice(2)
const leaving = async () => {
  const { Effect } = await import("effect")
  const { WorkDirectory } = await import("../../src/replay/index.vibe")
  const cli = [process.execPath, fileURLToPath(new URL("../../../smithers/bin/smithers.mjs", import.meta.url))]
  // On macOS the planner must run directly. Keep the shell fixture on Linux.
  const mac = process.platform === "darwin"
  const build = mac ? cli : ["/bin/sh", fileURLToPath(new URL("./smthrs-left.sh", import.meta.url)), ...cli]
  const replay = replayingWith(build, process.env)
  return {
    ...replay,
    run: (...params) => replay.run(...params).pipe(Effect.updateService(WorkDirectory, (work) => ({
      at: (directory) => Effect.gen(function*() {
        yield* work.at(directory)
        // Finalizers run in reverse order. Leave the same read-only module cache as
        // smthrs-left.sh after the real build finishes, just before replay cleanup.
        yield* Effect.addFinalizer(() => Effect.sync(() => {
          if (mac) {
            const mod = join(directory, "planner-machines/0000000000000000.gone-2-0badc0de/build-00000000/home/go/pkg/mod")
            mkdirSync(join(mod, "cache/download"), { recursive: true })
            for (const path of [join(mod, "cache/download"), join(mod, "cache"), mod]) chmodSync(path, 0o555)
          }
          writeFileSync(given, JSON.stringify({ directory }))
        }))
      })
    })))
  }
}
const parts = how === "reads"
  ? readingSilently(given)
  : how === "leaves"
  ? await leaving()
  : stoppingParts(given, how)
process.exitCode = await run(args, process.cwd(), process.env, parts, listenTo(process))
