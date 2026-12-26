import { CliRenderEvents, createCliRenderer, type Renderable, TextareaRenderable } from "@opentui/core"
import { createRoot } from "@opentui/react"
import { spyOn } from "bun:test"
import { writeFileSync } from "node:fs"
import { useEffect } from "react"
import { App } from "../src/app.tsx"
import * as Files from "../src/files.ts"
import "../src/native.ts"
import { fixture } from "../test/diff-focus-fixture.ts"

// No remote discovery or Git helper executes in this native PTY fixture.
process.env.SMITHERS_REPO = "fixture/diff-focus"
spyOn(Files, "lister").mockImplementation(() => () => [])
const data = fixture(process.cwd())
const renderer = await createCliRenderer({ exitOnCtrlC: false, targetFps: 30 })
const find = (node: Renderable): TextareaRenderable | undefined => {
  if (node instanceof TextareaRenderable) return node
  for (const child of node.getChildren()) {
    const found = find(child)
    if (found !== undefined) return found
  }
  return undefined
}
const state = process.env.SMITHERS_DIFF_FOCUS_STATE
let listening = false
if (state !== undefined) {
  renderer.on(CliRenderEvents.FRAME, () => {
    if (!listening) return
    const frame = new TextDecoder().decode(renderer.currentRenderBuffer.getRealCharBytes(true))
    writeFileSync(state, JSON.stringify({ frame, composer: find(renderer.root)?.plainText, prompts: data.prompts }))
  })
}
// The first frame can precede the App's keyboard subscription. Publish the
// initial state only after child effects have run, so the first Tab is real.
const Fixture = () => {
  useEffect(() => {
    listening = true
    renderer.requestRender()
  }, [])
  return <App host={data.host} resume={data.saved.file} seat="replay:fixture" models={[]} contextWindow={() => 10000} />
}
createRoot(renderer).render(<Fixture />)
