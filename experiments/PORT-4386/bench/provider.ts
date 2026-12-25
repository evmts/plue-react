/**
 * A synthetic provider speaking the wire shapes of Anthropic Messages and OpenAI Responses. It calls no model.
 *
 * The model id sets the answer: `syn-n800-r200-s0-tcase7` is 800 tokens at 200 a second after 0 ms of silent thinking,
 * counted under the tag `case7`. Rate 0 is flat out. Every token reads `<call>.<index>@<ms>`: as with a sampled model
 * no two calls give the same answer, so a lost, repeated or spliced token shows in the text itself.
 *
 * As at a real provider, closing the connection stops an ordinary call, and only `/cancel` stops a background one.
 */
import { type Handler, listen } from "./http.ts"

interface Counts {
  calls: number
  rejoins: number
  cancels: number
  tokens: number
}

interface Stored {
  readonly frames: Array<string>
  done: boolean
  stopped: boolean
  waiting: Array<() => void>
}

export const makeProvider = () => {
  const stats = new Map<string, Counts>()
  const stored = new Map<string, Stored>()
  let serial = 0
  const countsOf = (tag: string): Counts => {
    const counts = stats.get(tag) ?? { calls: 0, rejoins: 0, cancels: 0, tokens: 0 }
    stats.set(tag, counts)
    return counts
  }
  const encoder = new TextEncoder()
  const frame = (event: { readonly type: string }) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`
  const comment = ": keep-alive\n\n"

  async function* generate(kind: "anthropic" | "openai", modelId: string, stopped: () => boolean) {
    const read = (name: string) => Number(new RegExp(`-${name}(\\d+)`).exec(modelId)?.[1] ?? 0)
    const [count, rate, silentMs] = [read("n"), read("r"), read("s")]
    const counts = countsOf(/-t(\w+)/.exec(modelId)?.[1] ?? "none")
    counts.calls += 1
    const call = ++serial
    let sequence = 0
    const say = (event: { readonly type: string } & Record<string, unknown>) =>
      frame(kind === "openai" ? { ...event, sequence_number: sequence++ } : event)
    const id = `${kind === "openai" ? "resp" : "msg"}_${call}`
    yield kind === "openai"
      ? say({ type: "response.created", response: { id } })
      : say({ type: "message_start", message: { id, usage: { input_tokens: 1000, output_tokens: 0 } } }) +
        say({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })
    for (let left = silentMs; left > 0 && !stopped(); left -= 250) {
      await new Promise((resolve) => setTimeout(resolve, Math.min(left, 250)))
      yield comment
    }
    const startedAt = performance.now()
    for (let index = 0; index < count;) {
      const due = rate === 0 ? index + 16 : Math.floor((performance.now() - startedAt) * rate / 1000) + 1
      for (; index < Math.min(due, count); index++) {
        if (stopped()) return
        counts.tokens += 1
        const text = `${call}.${index}@${(performance.timeOrigin + performance.now()).toFixed(2)} `
        yield kind === "openai"
          ? say({ type: "response.output_text.delta", item_id: `item_${call}`, delta: text })
          : say({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } })
      }
      if (rate !== 0) await new Promise((resolve) => setTimeout(resolve, Math.max(1, 1000 / rate)))
      if (stopped()) return
    }
    yield kind === "openai"
      ? say({ type: "response.output_text.done", item_id: `item_${call}` }) + say({
        type: "response.completed",
        response: { id, usage: { input_tokens: 1000, output_tokens: count, total_tokens: 1000 + count } }
      })
      : say({ type: "content_block_stop", index: 0 }) +
        say({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: count } }) +
        say({ type: "message_stop" })
  }

  const stream = (frames: AsyncGenerator<string>, onCancel = () => {}): Response =>
    new Response(
      new ReadableStream<Uint8Array>({
        pull: async (controller) => {
          const next = await frames.next()
          if (next.done) controller.close()
          else controller.enqueue(encoder.encode(next.value))
        },
        cancel: onCancel
      }, { highWaterMark: 0 }),
      { headers: { "content-type": "text/event-stream" } }
    )

  async function* follow(call: Stored, from: number) {
    for (let at = from;;) {
      if (at < call.frames.length) yield call.frames[at++]!
      else if (call.done) return
      else await new Promise<void>((resolve) => call.waiting.push(resolve))
    }
  }

  const handler: Handler = async (request) => {
    const url = new URL(request.url)
    if (url.pathname === "/stats") return Response.json(countsOf(url.searchParams.get("tag") ?? "none"))
    const id = /^\/v1\/responses\/(\w+)/.exec(url.pathname)?.[1]
    if (id !== undefined) {
      const call = stored.get(id)
      if (call === undefined) return Response.json({ error: { message: "No such response" } }, { status: 404 })
      const tag = [...tags].find(([, ids]) => ids.has(id))?.[0] ?? "none"
      if (request.method === "POST") {
        call.stopped = true
        countsOf(tag).cancels += 1
        return Response.json({ id, status: "cancelled" })
      }
      countsOf(tag).rejoins += 1
      const after = Number(url.searchParams.get("starting_after"))
      const at = call.frames.findIndex((text) => {
        const sequence = /"sequence_number":(\d+)/.exec(text)?.[1]
        return sequence !== undefined && Number(sequence) > after
      })
      return stream(follow(call, at === -1 ? call.frames.length : at))
    }
    const body = await request.json() as { model: string; background?: boolean; store?: boolean }
    if (url.pathname === "/v1/messages" || body.background !== true) {
      let stopped = false
      return stream(
        generate(url.pathname === "/v1/messages" ? "anthropic" : "openai", body.model, () => stopped),
        () => {
          stopped = true
        }
      )
    }
    if (body.store !== true) return Response.json({ error: { message: "background needs store" } }, { status: 400 })
    const call: Stored = { frames: [], done: false, stopped: false, waiting: [] }
    const frames = generate("openai", body.model, () => call.stopped)
    const first = await frames.next()
    // One frame an entry, so a rejoin can start after any of them.
    const keep = (text: string) => call.frames.push(...text.split(/(?<=\n\n)/))
    keep(first.value!)
    const responseId = /"id":"(\w+)"/.exec(first.value!)![1]!
    stored.set(responseId, call)
    const tag = /-t(\w+)/.exec(body.model)?.[1] ?? "none"
    tags.set(tag, (tags.get(tag) ?? new Set()).add(responseId))
    void (async () => {
      for await (const text of frames) {
        keep(text)
        const { waiting } = call
        call.waiting = []
        for (const wake of waiting) wake()
      }
      call.done = true
      for (const wake of call.waiting) wake()
    })()
    return stream(follow(call, 0))
  }
  const tags = new Map<string, Set<string>>()
  return { handler, countsOf }
}

if (import.meta.main) {
  const { port } = await listen(makeProvider().handler, Number(process.argv[2] ?? 0))
  console.log(`PORT ${port}`)
}
