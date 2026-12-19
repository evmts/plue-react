import type { Receipt, Source } from "./State.ts"

/** An injected, host-owned GET. Give each adapter only the access it needs. */
export type Get = (url: string, signal: AbortSignal) => Promise<Response>
type About = Omit<Source, "read">
const object = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x)
function version(value: string) {
  if (value.length > 160) return false
  const match =
    /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/
      .exec(value)
  return !!match && !match[4]?.split(".").some((part) => /^0[0-9]+$/.test(part))
}

/** Don't expose URLs, response bodies or exception messages in diagnostics. */
export async function documentJson(response: Response, expectedStatus?: number): Promise<unknown> {
  if ((expectedStatus === undefined ? !response.ok : response.status !== expectedStatus) || !response.body) {
    await response.body?.cancel()
    throw new Error("Missing evidence")
  }
  const stream = response.body.getReader()
  const decoder = new TextDecoder("utf-8", { fatal: true })
  let size = 0
  let data = ""
  try {
    for (;;) {
      const chunk = await stream.read()
      if (chunk.done) {
        try {
          return JSON.parse(data + decoder.decode()) as unknown
        } catch {
          throw new TypeError("Invalid evidence document")
        }
      }
      size += chunk.value.byteLength
      if (size > 512 * 1024) throw new RangeError("Evidence exceeds size limit")
      data += decoder.decode(chunk.value, { stream: true })
    }
  } finally {
    await stream.cancel()
  }
}

/** Read an exact registry version or a tag. A manifest never proves a working install. */
export function npmCommand(
  info: Omit<About, "url">,
  get: Get,
  name: string,
  command: string,
  tag = "latest",
  now = Date.now
): Source {
  const part = /^[a-z0-9][a-z0-9_.-]*$/
  if (
    !/^(@[a-z0-9][a-z0-9_.-]*\/)?[a-z0-9][a-z0-9_.-]*$/.test(name) || !part.test(command) ||
    !(version(tag) || /^[a-z][a-z0-9-]*$/.test(tag))
  ) throw new TypeError("Invalid package or command")
  const url = "https://registry.npmjs.org/" + name.replace("/", "%2f") + "/" + tag
  return {
    ...info,
    url,
    async read(signal) {
      const response = await get(url, signal)
      if (response.status === 404) {
        await response.body?.cancel()
        return { at: now(), status: "fail", detail: name + "@" + tag + " was not found" }
      }
      const pkg = await documentJson(response)
      if (
        !object(pkg) || pkg.name !== name || typeof pkg.version !== "string" || !version(pkg.version) ||
        (version(tag) && pkg.version !== tag)
      ) throw new TypeError("Unexpected package")
      const bin = pkg.bin
      const entry = object(bin) && Object.hasOwn(bin, command) ?
        bin[command]
        : name.split("/").at(-1) === command && typeof bin === "string"
        ? bin
        : undefined
      const found = typeof entry === "string" && entry.trim().length > 0
      return {
        at: now(),
        status: found ? "pass" : "fail",
        subject: pkg.version,
        detail: name + "@" + pkg.version + (found ? " declares " : " lacks ") + command
      }
    }
  }
}

/** Confirm an HTTP contract, including expected signed-out refusals. */
export function endpoint(
  info: About,
  get: Get,
  expected: number,
  accept?: (body: unknown) => boolean,
  now = Date.now
): Source {
  return {
    ...info,
    async read(signal) {
      const response = await get(info.url, signal)
      const at = now()
      const actual = response.status
      if (actual !== expected || !accept) {
        await response.body?.cancel()
        return {
          at,
          status: actual === expected ? "pass" : "fail",
          detail: "HTTP " + actual + " (expected " + expected + ")"
        }
      }
      const valid = accept(await documentJson(response, expected))
      return {
        at,
        status: valid ? "pass" : "fail",
        detail: "HTTP " + actual + (valid ? " · response verified" : " · unexpected response")
      }
    }
  }
}

/** Point-in-time evidence. A refresh of a document keeps the producer's clock. */
export function recorded(info: About, obtain: (signal: AbortSignal) => Promise<Receipt | undefined>): Source {
  return {
    ...info,
    async read(signal) {
      const receipt = await obtain(signal)
      if (!receipt) throw new Error("Receipt missing")
      return receipt
    }
  }
}
