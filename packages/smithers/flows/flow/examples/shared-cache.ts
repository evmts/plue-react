/**
 * SharedCache example: stale-while-revalidate across durable flow executions.
 *
 * First call fetches synchronously (cold miss). Subsequent calls return stale
 * data immediately and revalidate in the background. `fresh: true` blocks
 * until revalidation completes.
 */
import { SharedCache } from "@smthrs/flow"
import * as Effect from "effect/Effect"

const fetchRepos = () =>
  Effect.gen(function*() {
    yield* Effect.logInfo("Fetching repos from API...")
    yield* Effect.sleep(100)
    return ["smithersai/smithers", "evmts/guillotine", "evmts/zevm"]
  })

const program = Effect.gen(function*() {
  // Cold miss — executes fetchRepos synchronously
  const first = yield* SharedCache.query({
    key: "repos/evmts",
    fn: fetchRepos,
    staleTime: 30_000
  })
  yield* Effect.logInfo(`Cold: ${first.data.length} repos, stale=${first.isStale}`)

  // Fresh hit — returns immediately, no fetch
  const second = yield* SharedCache.query({
    key: "repos/evmts",
    fn: fetchRepos,
    staleTime: 30_000
  })
  yield* Effect.logInfo(`Fresh: ${second.data.length} repos, stale=${second.isStale}`)

  // Stale hit (staleTime=0) — returns cached, revalidates in background
  const stale = yield* SharedCache.query({
    key: "repos/evmts",
    fn: fetchRepos
  })
  yield* Effect.logInfo(`Stale: ${stale.data.length} repos, fetching=${stale.isFetching}`)

  // Blocking fresh — waits for revalidation to complete
  const fresh = yield* SharedCache.query({
    key: "repos/evmts",
    fn: fetchRepos,
    fresh: true
  })
  yield* Effect.logInfo(`Fresh (blocking): ${fresh.data.length} repos`)

  // Scoped to a specific flow
  const scoped = yield* SharedCache.query({
    key: "repos/evmts",
    fn: fetchRepos,
    scope: { flow: "dep-lookup" }
  })
  yield* Effect.logInfo(`Scoped: ${scoped.data.length} repos`)
})

SharedCache.withStore(program).pipe(Effect.runPromise)
