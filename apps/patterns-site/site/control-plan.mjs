// Smithers topology for the control blocks. Every wait, race, join, recovery
// and decision here is a Node, so the engine alone schedules and interrupts.
const copies = { map: "limit", retry: "limit", debate: "limit", optimizer: "limit" }

// How often a block plans its paths, and how many actions it adds itself.
export function controlSize(step) {
  const times = copies[step.kind] ? Number(step[copies[step.kind]]) : 1
  const own = step.kind === "suite" ? 2 + step.checks.length
    : step.kind === "debate" ? 2 + times * step.lists.length
    : step.kind === "memory" ? 1 : 2 + times
  return { times, own }
}

export function controlPlan({ Node, bind, capture, call, sequence }) {
  const map = (node, label, body) => Node.map(node, capture({ map: label }, body))
  const field = (label, name, value) => capture({ field: label }, raw => JSON.parse(raw)[name] === value)

  const plans = {
    memory: (step, start) => start,

    suite: (step, start) => bind(start, state => bind(
      Node.all(Object.fromEntries(step.checks.map((check, i) => [String(i), call(step, state, "check:" + i)]))),
      parts => call(step, state, "verdict", parts))),

    race: (step, start) => bind(start, state => bind(
      Node.any(Object.fromEntries(step.lists.map((items, i) => [String(i),
        map(sequence(items, Node.succeed(state)), "lane" + i, raw => JSON.stringify({ ...JSON.parse(raw), winner: i }))]))),
      won => call(step, won, "finish"))),

    quorum: (step, start) => bind(start, state => bind(
      Node.quorum(Number(step.need), Object.fromEntries(step.lists.map((items, i) =>
        [String(i), sequence(items, Node.succeed(state))]))),
      parts => call(step, state, "join", parts))),

    timeout: (step, start) => bind(start, state => bind(Node.branch(
      Node.race({ work: sequence(step.lists[0], Node.succeed(state)), clock: call(step, state, "clock") }), {
        if: field("expired", "expired", true),
        then: late => sequence(step.lists[1], Node.succeed(late)),
        else: done => Node.succeed(done)
      }), done => call(step, done, "finish"))),

    catch: (step, start) => bind(start, state => bind(Node.catch(sequence(step.lists[0], Node.succeed(state)), {
      onFailure: error => bind(call(step, state, "recover", { error }), next => sequence(step.lists[1], Node.succeed(next)))
    }), done => call(step, done, "finish"))),

    retry(step, start) {
      const limit = Number(step.limit)
      const attempt = (state, n) => {
        const body = sequence(step.lists[0], Node.succeed(state))
        if (n === limit) return body
        return Node.catch(body, {
          onFailure: error => bind(call(step, state, "wait:" + n, { error }), next => attempt(next, n + 1))
        })
      }
      return bind(bind(start, state => attempt(state, 1)), done => call(step, done, "finish"))
    },

    // The list is run-time data, so plan the largest allowed run. Each worker
    // takes every nth item and starts one only after finishing the last.
    map(step, start) {
      const limit = Number(step.limit), width = Math.min(limit, Number(step.concurrency))
      const worker = (state, first) => {
        let carry = map(Node.succeed(state), "open", raw => JSON.stringify({ base: JSON.parse(raw), results: {} }))
        for (let i = first; i < limit; i += width) {
          carry = Node.branch(carry, {
            if: capture({ item: i }, raw => i < JSON.parse(raw).base.items.length),
            then: held => bind(sequence(step.lists[0], map(Node.succeed(held), "item" + i, raw => {
              const { base } = JSON.parse(raw)
              return JSON.stringify({ value: base.items[i], values: base.values })
            })), out => map(Node.succeed({ held, out }), "keep" + i, ({ held, out }) => {
              const next = JSON.parse(held)
              next.results[i] = JSON.parse(out).value
              return JSON.stringify(next)
            })),
            else: held => Node.succeed(held)
          })
        }
        return map(carry, "close", raw => JSON.stringify({ value: JSON.stringify(JSON.parse(raw).results), values: {} }))
      }
      return bind(start, state => bind(
        Node.all(Object.fromEntries(Array.from({ length: width }, (_, i) => [String(i), worker(state, i)]))),
        parts => call(step, state, "collect", parts)))
    },

    debate(step, start) {
      let turn = start
      for (let round = 1; round <= Number(step.limit); round++) {
        for (const [i, items] of step.lists.entries()) {
          turn = bind(turn, state => bind(sequence(items, Node.succeed(state)),
            said => call(step, state, "turn:" + round + ":" + i, { said })))
        }
      }
      return bind(turn, state => call(step, state, "join"))
    },

    optimizer(step, start) {
      const limit = Number(step.limit)
      const round = (state, n) => bind(sequence(step.lists[0], Node.succeed(state)), candidate =>
        bind(sequence(step.lists[1], Node.succeed(candidate)), judged => {
          const kept = call(step, judged, "score:" + n, { prior: state, candidate })
          return n === limit ? kept : Node.branch(kept, {
            if: field("reached" + n, "choice", 0),
            then: done => Node.succeed(done),
            else: next => round(next, n + 1)
          })
        }))
      return bind(bind(start, state => round(state, 1)), done => call(step, done, "finish"))
    }
  }
  return (step, start) => plans[step.kind](step, start)
}
