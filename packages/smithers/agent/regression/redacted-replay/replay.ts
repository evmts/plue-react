/** Turns a fixture back into a session the loop can run. Every string here is written in this file. */
import type { Fixture } from "./fixture.ts"
import type { Session, Tool } from "./loop.ts"

type Frame = Fixture["frames"][number]
type Call = Frame["calls"][number]
type End = Frame["end"]

const fence = (cell: string): string => `\`\`\`cell\n${cell}\n\`\`\``

const refusal = (code: Frame["refused"][number]): string => {
  switch (code) {
    case "no_cell": return "No cell here."
    case "imports_forbidden": return fence(`import value from "placeholder"`)
    default: return fence("const = 1")
  }
}

const ending = (end: End): string => {
  switch (end.kind) {
    case "continue": return end.justified ? `ctx.justify("placeholder reason")` : ""
    case "complete":
      return end.claim === "plain"
        ? `ctx.done("placeholder answer")`
        : `ctx.done("I ran \`node placeholder.js\` and it passed.")`
    case "park": return `ctx.park(${JSON.stringify(end.reason)}, "placeholder question")`
    case "raised":
      return end.name === "custom"
        ? `const raised = new Error("placeholder"); raised.name = "PlaceholderError"; throw raised`
        : `throw new ${end.name}("placeholder")`
    case "rejected":
      if (end.code === "compile_failed") return `throw new SyntaxError("placeholder")`
      if (end.reason === "heap") return `const held = []; while (true) held.push(new Array(100000).fill(7))`
      if (end.reason === "stack") return `const deep = () => deep() + 1; deep()`
      return `while (true) {}`
  }
}

const callLine = (call: Call, name: string): string => {
  const input = call.outcome === "invalid_input" ? `{ other: ${call.input} }` : `{ key: ${call.input} }`
  const at = call.outcome.startsWith("checkpoint_") ? ", { at: ctx.base }" : ""
  return `await ctx.call(${JSON.stringify(name)}, ${input}${at})`
}

const reply = (frame: Frame, index: number): string => {
  if (frame.end.kind === "rejected" && frame.end.phase === "parse") return refusal(frame.end.code)
  const lines = [
    ...frame.calls.map((call) => callLine(call, `tool_${call.tool}`)),
    ...frame.unreached.map((code, at) =>
      code === "unknown_flow"
        ? `const unreached_${index}_${at} = await ctx.call("absent_tool", {}); console.log(unreached_${index}_${at})`
        : `const unreached_${index}_${at} = await ctx.checkpoint(); console.log(unreached_${index}_${at})`
    ),
    ...(frame.printed > 0 && frame.unreached.length === 0 ? [`console.log("printed ${frame.printed}")`] : []),
    ending(frame.end)
  ].filter((line) => line !== "")
  if (lines.length === 0) lines.push(`const quiet_${index} = true`)
  // The history says how many blocks the reply had, not where they split.
  const blocks = Math.max(1, Math.min(frame.blocks, lines.length))
  return [...lines.slice(0, blocks - 1), lines.slice(blocks - 1).join("\n")].map(fence).join("\n\n")
}

const toolOf = (fixture: Pick<Fixture, "frames">, effect: Fixture["tools"][number], tool: number): Tool => {
  // Calls refused before the handler never reach it, so they take no turn in its script.
  const script = fixture.frames.flatMap((frame) => frame.calls).filter((call) =>
    call.tool === tool && (call.outcome === "success" || call.outcome === "flow_failed")
  )
  return {
    name: `tool_${tool}`,
    description: effect === "write" ? "Placeholder write." : "Placeholder read.",
    requires: ["key"],
    writes: effect === "write",
    reply: (_input, index) => {
      const call = script[Math.min(index, script.length - 1)]
      if (call === undefined || call.outcome !== "success") return { fail: "placeholder failure" }
      return {
        ok: { value: call.value, ...(call.exit === "none" ? {} : { exitCode: call.exit === "zero" ? 0 : 1 }) }
      }
    }
  }
}

/** The session a fixture describes. `expected` is not read: the loop has to reach it. */
export const sessionOf = (fixture: Omit<Fixture, "expected">): Session => ({
  session: "placeholder-session",
  prompt: "Do the placeholder task.",
  replies: fixture.frames.flatMap((frame, index) => [...frame.refused.map(refusal), reply(frame, index)]),
  tools: fixture.tools.map((effect, tool) => toolOf(fixture, effect, tool)),
  maxFrames: fixture.maxFrames,
  readOnlyCap: fixture.readOnlyCap,
  claimCap: fixture.claimCap
})
