import { DurableWriter } from "@smthrs/database"
import * as NodeDatabase from "@smthrs/database/node/NodeDatabase"
import { Effect, Layer } from "effect"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { expect, it } from "vitest"
import * as ScoreStore from "../src/ScoreStore.ts"
import * as SqlScoreStore from "../src/SqlScoreStore.ts"

// Budget for two separate compiler startups under coverage and a final journal read.
const launchTimeout = 45_000

// Keep the basename distinct from quickstart.test.vibe. On case-insensitive volumes
// the TypeScript test would otherwise hide the VibeLang test from the compiler.
it("reuses the quickstart journal on restart", { timeout: 2 * launchTimeout + 15_000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), "scoring-quickstart-"))
  // Keep the executable beside this test so Node resolves the workspace
  // dependencies; run it in a separate empty workspace with an on-disk journal.
  const script = fileURLToPath(new URL(`./.quickstart-${process.pid}.ts`, import.meta.url))
  const page = readFileSync(new URL("../docs/quickstart.md", import.meta.url), "utf8")
  const source = [...page.matchAll(/```ts\n([\s\S]*?)```/g)].map((match) => match[1]).join("\n")
  expect(source).toContain("NodeRuntime.layerHost")
  writeFileSync(script, source)
  try {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      // The workspace resolves dependencies to their sources, some of them `.vibe`.
      execFileSync(process.execPath, ["--import", import.meta.resolve("vibelang/register"), script], {
        cwd: directory,
        timeout: launchTimeout,
        stdio: "pipe"
      })
    }
    const aggregate = await Effect.runPromise(
      Effect.gen(function*() {
        const store = yield* ScoreStore.ScoreStore
        return yield* store.aggregate("greet/ada")
      }).pipe(
        Effect.provide(SqlScoreStore.layer),
        Effect.provide(
          DurableWriter.layer().pipe(
            Layer.provideMerge(NodeDatabase.layer({ filename: join(directory, ".flows/scoring.sqlite") }))
          )
        )
      )
    )
    expect(aggregate).toEqual({ count: 1, mean: 1, min: 1, inconclusive: 0 })
  } finally {
    rmSync(script, { force: true })
    rmSync(directory, { recursive: true, force: true })
  }
})
