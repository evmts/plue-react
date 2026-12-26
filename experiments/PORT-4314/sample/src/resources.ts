import { open } from "node:fs/promises"

export async function readText(path: string): Promise<string> {
  const handle = await open(path, "r")
  try {
    return await handle.readFile("utf8")
  } finally {
    await handle.close()
  }
}

export function watch(poll: () => void): () => void {
  const timer = setInterval(poll, 1000)
  return () => clearInterval(timer)
}
