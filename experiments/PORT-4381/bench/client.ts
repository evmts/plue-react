/** One client for every arm: it speaks only the HTTP surface. */
import type { Arm } from "../arms/arm.ts"

export interface Reply {
  readonly ok: boolean
  /** What the flow said, or the error code. */
  readonly text: string
  readonly message: string
}

export const call = async (arm: Pick<Arm, "fetch">, name: string, input: unknown): Promise<Reply> => {
  const response = await arm.fetch(
    new Request(`http://localhost/${name.split("/").map(encodeURIComponent).join("/")}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input)
    })
  )
  const body = await response.json() as { ok: boolean; data?: { said?: string }; error?: { code?: string; message?: string } }
  return {
    ok: body.ok === true,
    text: body.ok === true ? body.data?.said ?? "" : body.error?.code ?? "",
    message: body.error?.message ?? ""
  }
}

/**
 * Every listed flow with its description and the names of its payload fields. A field that may be left out ends in `?`.
 *
 * Incur picks a method from the command's last word (`run/list` is a GET) and then puts the fields in the query. It
 * lists a flow that also has children as `<name>/self`. Both are folded back here, so listings compare across arms.
 */
export const list = async (arm: Pick<Arm, "fetch">): Promise<ReadonlyMap<string, string>> => {
  const document = await (await arm.fetch(new Request("http://localhost/openapi.json"))).json() as {
    paths: Record<string, Record<string, any>>
  }
  const flows = new Map<string, string>()
  for (const [route, methods] of Object.entries(document.paths)) {
    const operation = methods.post ?? methods.get ?? methods.put ?? methods.patch ?? methods.delete
    if (operation === undefined) continue
    const schema = operation.requestBody?.content?.["application/json"]?.schema ?? {}
    const required = new Set(schema.required ?? [])
    const names = Object.keys(schema.properties ?? {})
    for (const { name, required: needed } of operation.parameters ?? []) {
      names.push(name)
      if (needed === true) required.add(name)
    }
    const fields = names.sort().map((name) => required.has(name) ? name : `${name}?`)
    const flow = decodeURIComponent(route.slice(1)).replace(/\/self$/, "")
    flows.set(flow, `${operation.summary ?? operation.description ?? ""} (${fields.join(", ")})`)
  }
  return flows
}
