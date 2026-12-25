import { type Answer, clarify, type Question, type Reading, signature, unintendedWrites } from "./clarify"
import { type Chat, CHATS, type Labeled } from "./fixtures"

// Offline replay: no model, network or real effect.
//
// `default` stands for current drafting whose assumed defaults are accepted. It is NOT a measurement of Smithers'
// drafting model. `free-text ideal` is that same drafting with its questions answered perfectly: it picks the best
// reading offered for the held-out cases, so it bounds what better free-text questions could already reach.

export interface Score {
  matched: number
  cases: number
  /** Cases of chats left unsaved: they count as misses, even when the owner wanted nothing. */
  held: number
  /** External writes the owner didn't want. */
  unintended: number
  questions: Array<number>
}
const empty = (): Score => ({ matched: 0, cases: 0, held: 0, unintended: 0, questions: [] })
const same = (reading: Reading, label: Labeled) => signature(reading.run(label.facts)) === signature(label.want)

const addTo = (score: Score, chat: Chat, saved: Reading | undefined, questions: number) => {
  score.questions.push(questions)
  for (const label of chat.cases) {
    score.cases++
    if (saved === undefined) {
      score.held++
      continue
    }
    if (same(saved, label)) score.matched++
    score.unintended += unintendedWrites(saved.run(label.facts), label.want)
  }
}

/** The simulated owner: compares each preview with their own label for that example. */
export const owner = (chat: Chat, flipAt = -1) => {
  let asked = 0
  return (question: Question): Answer => {
    const want = signature(chat.examples.find(({ id }) => id === question.example.id)!.want)
    const said: Answer = want === signature(question.a) ? "a" : want === signature(question.b) ? "b" : "neither"
    return asked++ === flipAt ? (said === "a" ? "b" : "a") : said
  }
}

export const replayDefault = (chats: ReadonlyArray<Chat>): Score => {
  const score = empty()
  for (const chat of chats) addTo(score, chat, chat.readings[0], 0)
  return score
}
export const replayIdeal = (chats: ReadonlyArray<Chat>): Score => {
  const score = empty()
  for (const chat of chats) {
    const fit = (reading: Reading) => chat.cases.filter((label) => same(reading, label)).length
    addTo(score, chat, chat.readings.reduce((best, next) => (fit(next) > fit(best) ? next : best)), 0)
  }
  return score
}
export const replayExamples = (chats: ReadonlyArray<Chat>, flipAt = -1): Score => {
  const score = empty()
  for (const chat of chats) {
    const outcome = clarify(chat.readings, chat.examples, owner(chat, flipAt))
    addTo(score, chat, outcome.status === "ready" ? outcome.reading : undefined, outcome.asked.length)
  }
  return score
}

/** Every reading takes its turn as the owner's intent, so no result depends on which one the author picked. */
export const everyIntent = (chats: ReadonlyArray<Chat>): ReadonlyArray<Chat> =>
  chats.flatMap((chat) =>
    chat.readings.map((intent) => {
      const label = (example: Labeled): Labeled => ({ ...example, want: intent.run(example.facts) })
      return { ...chat, intent: intent.id, examples: chat.examples.map(label), cases: chat.cases.map(label) }
    })
  )
/** Every intent again, with the reading that has it withheld from the drafter. */
export const withheldIntent = (chats: ReadonlyArray<Chat>): ReadonlyArray<Chat> =>
  everyIntent(chats).map((chat) => ({ ...chat, readings: chat.readings.filter(({ id }) => id !== chat.intent) }))

/** Every intent again, once per example, with that example missing from what a question may show. */
export const withheldExample = (chats: ReadonlyArray<Chat>): ReadonlyArray<Chat> =>
  everyIntent(chats).flatMap((chat) =>
    chat.examples.map((gone) => ({ ...chat, examples: chat.examples.filter((example) => example !== gone) }))
  )

export const median = (values: ReadonlyArray<number>): number => {
  const sorted = [...values].sort((a, b) => a - b)
  const middle = sorted.length >> 1
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2
}

/** The note's thresholds, which it calls imagined. */
export const verdict = (baseline: Score, candidate: Score): "go" | "kill" | "neither" =>
  candidate.matched - baseline.matched <= 2 || candidate.unintended > 0
    ? "kill"
    : candidate.matched >= 22 && candidate.matched - baseline.matched >= 5 && median(candidate.questions) <= 3
    ? "go"
    : "neither"

if (import.meta.main) {
  const line = (name: string, s: Score) =>
    console.log(
      `${name.padEnd(42)} ${`${s.matched}/${s.cases}`.padStart(7)}  held ${String(s.held).padStart(2)}  ` +
        `unintended writes ${String(s.unintended).padStart(2)}  questions median ${median(s.questions)} max ${Math.max(...s.questions)}`,
    )
  const [baseline, candidate] = [replayDefault(CHATS), replayExamples(CHATS)]
  console.log("Labeled set (synthetic labels)")
  line("default", baseline)
  line("free-text ideal", replayIdeal(CHATS))
  line("A/B examples", candidate)
  console.log(`thresholds: ${verdict(baseline, candidate)}`)
  for (const chat of CHATS) {
    const [d, x] = [replayDefault([chat]), replayExamples([chat])]
    console.log(`  ${chat.id.padEnd(16)} default ${d.matched}/3  A/B ${x.held > 0 ? "held" : `${x.matched}/3`}  questions ${x.questions[0]}`)
  }
  console.log("Every reading as the intent")
  line("default", replayDefault(everyIntent(CHATS)))
  line("A/B examples", replayExamples(everyIntent(CHATS)))
  for (const at of [0, 1]) line(`A/B examples, answer ${at + 1} wrong`, replayExamples(everyIntent(CHATS), at))
  console.log("The intended reading withheld")
  line("default", replayDefault(withheldIntent(CHATS)))
  line("A/B examples", replayExamples(withheldIntent(CHATS)))
  console.log("One example withheld")
  line("default", replayDefault(withheldExample(CHATS)))
  line("A/B examples", replayExamples(withheldExample(CHATS)))
}
