// node bench/run.ts --repo=<bare repository> [--runs=3] [--commits=20] [--word=createElement] [--network=fast|slow]
// Every arm answers the same queries at the same commit, and every answer is compared with `git grep`.
import { basename } from "node:path"
import { parseArgs } from "node:util"
import type { Match } from "../src/corpus.ts"
import { Snapshot } from "../src/snapshot.ts"
import { archive, corpusOf, grepBody, openOne, readEverything, refreshArchive, serverGrep } from "./arms.ts"
import { connect, REPO } from "./host.ts"
import { git, gitGrep, type Network, startProvider } from "./provider.ts"

const { values } = parseArgs({
  options: {
    repo: { type: "string" },
    runs: { type: "string", default: "3" },
    commits: { type: "string", default: "20" },
    word: { type: "string", default: "createElement" },
    network: { type: "string", default: "fast" }
  }
})
if (values.repo === undefined) throw new Error("--repo=<bare git repository> is required")
const networks: Record<string, Network> = {
  fast: { rttMs: 40, mbitPerSecond: 50 },
  slow: { rttMs: 200, mbitPerSecond: 5 }
}
const network = networks[values.network]
if (network === undefined) throw new Error("--network=fast|slow")
const runs = Number(values.runs)
const repo = values.repo
const head = git(repo, "rev-parse", "HEAD").toString().trim()
const old = git(repo, "rev-parse", `HEAD~${values.commits}`).toString().trim()

// The first question, then the same word typed a letter at a time, then other kinds of question.
interface Question {
  readonly pattern: string
  readonly regex?: boolean
  readonly ignoreCase?: boolean
}
const questions: ReadonlyArray<Question> = [
  { pattern: values.word },
  ...Array.from({ length: values.word.length - 2 }, (_, i) => ({ pattern: values.word.slice(0, i + 3) })),
  { pattern: "todo", ignoreCase: true },
  { pattern: "\\bfunction\\s+\\w+Error\\(", regex: true },
  { pattern: "no such text zzqqxx" }
]
const flagsOf = ({ ignoreCase, regex }: Question) => [regex ? "-P" : "-F", ...(ignoreCase ? ["-i"] : [])]
const bodyOf = (question: Question) => grepBody(head, question.pattern, flagsOf(question))
const truth = questions.map((question) => JSON.stringify(gitGrep(repo, head, question.pattern, flagsOf(question))))
const oldTruth = JSON.stringify(gitGrep(repo, old, values.word, ["-F"]))

const provider = await startProvider(repo)
const { client, remote } = await connect(provider.origin)
const files = git(repo, "ls-tree", "-r", "--name-only", head).toString().split("\n").slice(0, -1)
const shown = files.find((path) => path.toLowerCase() === "readme.md") ?? files[0]!
{
  const base = `/api/repos/${encodeURIComponent(REPO)}`
  const list = []
  for (let cursor = 0; cursor < files.length; cursor += 5000) {
    list.push({ path: `${base}/files?ref=${head}&recursive=true&limit=5000${cursor > 0 ? `&cursor=${cursor}` : ""}` })
  }
  await provider.warm([
    ...list,
    ...files.map((path) => ({ path: `${base}/file?ref=${head}&path=${encodeURIComponent(path)}` })),
    ...questions.map((question) => ({ path: `${base}/grep`, body: bodyOf(question) })),
    ...[old, head].map((ref) => ({ path: `${base}/archive?ref=${ref}` })),
    { path: `${base}/diff?base=${old}&ref=${head}` }
  ])
}

interface Sample {
  readonly ms: number
  readonly bytes: number
  readonly requests: number
}
const samples = new Map<string, Array<Sample>>()
const wrong: Array<string> = []
const measure = async <A>(name: string, run: () => Promise<A> | A): Promise<A> => {
  provider.meter()
  const start = performance.now()
  const value = await run()
  const ms = performance.now() - start
  samples.set(name, [...(samples.get(name) ?? []), { ms, ...provider.meter() }])
  return value
}
const check = (arm: string, i: number, matches: ReadonlyArray<Match>) => {
  if (JSON.stringify(matches) !== truth[i]) wrong.push(`${arm}: ${JSON.stringify(questions[i])}`)
}

/** Asks the rest of the questions, then the same ones again with the provider refusing. */
const ask = async (arm: string, search: (i: number) => Promise<ReadonlyArray<Match>> | ReadonlyArray<Match>) => {
  for (let i = 1; i < questions.length; i++) check(arm, i, await measure(`${arm} | next question`, () => search(i)))
  provider.refuse(503)
  let answered = 0
  for (let i = 0; i < questions.length; i++) {
    try {
      check(`${arm} offline`, i, await search(i))
      answered++
    } catch {
      // No answer without the provider: that is the result.
    }
  }
  provider.refuse(undefined)
  offline.set(arm, `${answered}/${questions.length}`)
}
const offline = new Map<string, string>()

const arms: ReadonlyArray<() => Promise<void>> = [
  async () => {
    const corpus = await measure("today: read every file | first answer", async () => {
      const made = await readEverything(client, head, 32)
      check("today", 0, made.search(questions[0]!).matches)
      return made
    })
    // Kept in memory after that, which today's callers do not do; it shares the snapshot's search code.
    await ask("today: read every file", (i) => corpus.search(questions[i]!).matches)
  },
  async () => {
    await measure("improved: server grep | first answer", async () =>
      check("grep", 0, await serverGrep(provider.origin, bodyOf(questions[0]!))))
    await ask("improved: server grep", (i) => serverGrep(provider.origin, bodyOf(questions[i]!)))
  },
  async () => {
    const corpus = await measure("improved: archive | first answer", async () => {
      const made = corpusOf(await archive(provider.origin, head))
      check("archive", 0, made.search(questions[0]!).matches)
      return made
    })
    await ask("improved: archive", (i) => corpus.search(questions[i]!).matches)
    const held = await archive(provider.origin, old)
    const moved = await measure("improved: archive | move to new commit", async () => {
      const made = corpusOf(await refreshArchive(provider.origin, held, old, head))
      check("archive moved", 0, made.search(questions[0]!).matches)
      return made
    })
    for (let i = 1; i < questions.length; i++) check("archive moved", i, moved.search(questions[i]!).matches)
  },
  async () => {
    const snapshot = await measure("new: git snapshot | first answer", async () => {
      const made = await Snapshot.clone(remote, head)
      check("snapshot", 0, made.search(questions[0]!).matches)
      return made
    })
    await ask("new: git snapshot", (i) => snapshot.search(questions[i]!).matches)
    await measure("new: git snapshot | open a file", () => snapshot.read(shown))
    const held = await Snapshot.clone(remote, old)
    if (JSON.stringify(held.search(questions[0]!).matches) !== oldTruth) wrong.push("snapshot at the old commit")
    const moved = await measure("new: git snapshot | move to new commit", async () => {
      const made = await held.update(remote, head)
      check("snapshot moved", 0, made.search(questions[0]!).matches)
      return made
    })
    for (let i = 1; i < questions.length; i++) check("snapshot moved", i, moved.search(questions[i]!).matches)
    const saved = await moved.save()
    const loaded = await measure("new: git snapshot | reopen from disk bytes", async () => {
      const made = await Snapshot.load(saved)
      check("snapshot loaded", 0, made.search(questions[0]!).matches)
      return made
    })
    if (loaded.commit !== head) wrong.push("snapshot loaded: commit")
  },
  async () => {
    await measure("today: read every file | open a file", () => openOne(client, head, shown))
  }
]

provider.use({ rttMs: 0, mbitPerSecond: Infinity })
// One untimed pass of the arms that are cheap to repeat, so no arm pays for compiling code.
await readEverything(client, head, 32)
corpusOf(await archive(provider.origin, head)).search(questions[0]!)
await (await Snapshot.clone(remote, old)).update(remote, head)
provider.use(network)
// Each run starts with another arm.
for (let run = 0; run < runs; run++) {
  for (let i = 0; i < arms.length; i++) await arms[(run + i) % arms.length]!()
}
provider.close()

const middle = (list: ReadonlyArray<number>) => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)]!
const round = (value: number) => value < 10 ? Number(value.toFixed(2)) : Math.round(value)
console.log(JSON.stringify({
  repo: basename(repo),
  commit: head,
  files: files.length,
  network: { name: values.network, ...network },
  runs,
  matches: (JSON.parse(truth[0]!) as Array<unknown>).length,
  wrong
}))
console.table(Object.fromEntries([...samples].sort(([a], [b]) => a.split(" | ")[1]!.localeCompare(b.split(" | ")[1]!)).map((
  [name, list]
) => [name, {
  "median ms": round(middle(list.map(({ ms }) => ms))),
  "min ms": round(Math.min(...list.map(({ ms }) => ms))),
  "max ms": round(Math.max(...list.map(({ ms }) => ms))),
  "median KB": round(middle(list.map(({ bytes }) => bytes)) / 1000),
  requests: middle(list.map(({ requests }) => requests)),
  n: list.length
}])))
console.log("answered while the provider refuses:", Object.fromEntries(offline))
if (wrong.length > 0) process.exitCode = 1
