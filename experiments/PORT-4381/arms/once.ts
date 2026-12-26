/** One request against a newly started original, for `restart.ts`. */
import { open } from "./original.ts"

let text = ""
for await (const chunk of process.stdin) text += chunk
const { body, method, root, url } = JSON.parse(text)
let answer: string
try {
  const arm = await open({ root })
  const response = await arm.fetch(
    new Request(url, method === "POST" ? { method, headers: { "content-type": "application/json" }, body } : { method })
  )
  answer = await response.text()
} catch (error) {
  answer = JSON.stringify({ ok: false, error: { code: (error as { code?: string }).code ?? "open_failed", message: "" } })
}
process.stdout.write(answer, () => process.exit(0))
