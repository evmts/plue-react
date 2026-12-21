// No prompts, results or credentials are sent to the download hosts.
const cdn = "https://cdn.jsdelivr.net/npm/@wllama/wllama@2.4.0/esm/"
const weights = "https://huggingface.co/Qwen/Qwen2.5-0.5B-Instruct-GGUF/resolve/9217f5db79a29953eb74d5343926648285ec7e67/qwen2.5-0.5b-instruct-q4_k_m.gguf"
let model, queue = Promise.resolve()
export let cached

async function asset(file, digest, signal, fetch) {
  const response = await fetch(cdn + file, { signal, integrity: "sha256-" + digest, credentials: "omit" })
  if (!response.ok) throw new Error("The local inference library could not be downloaded.")
  return URL.createObjectURL(await response.blob())
}

async function load(signal, progress, cache, fetch) {
  progress("Loading on-device model…")
  const script = await asset("index.min.js", "VS4LSHBP59QH7kyc9EF340y/RvePY3Ec9l16PjxvVTc=", signal, fetch)
  const wasm = await asset("single-thread/wllama.wasm", "rO0MdZ9mjhfWGBFLhoi/VbMiidvb0ItuMlSwvHWDitU=", signal, fetch)
  let engine
  try {
    const { Wllama } = await import(script)
    engine = new Wllama({ "single-thread/wllama.wasm": wasm }, { suppressNativeLog: true,
      logger: { log() {}, warn() {}, debug() {}, error() {} } })
    const config = { n_ctx: 4096, n_threads: 1 }
    let previous = -1
    const progressCallback = ({ loaded }) => {
      const mb = Math.floor(loaded / 1e6)
      if (mb !== previous) progress("Downloading Qwen · " + mb + " / 492 MB")
      previous = mb
    }
    if (cache) {
      await engine.loadModelFromUrl(weights, { ...config, signal, progressCallback })
    } else {
      const response = await fetch(weights, { signal, cache: "no-store", credentials: "omit" })
      if (!response.ok) throw new Error("Model download failed.")
      const reader = response.body.getReader()
      const chunks = []
      let loaded = 0
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        loaded += value.length
        chunks.push(value)
        progressCallback({ loaded })
      }
      if (loaded !== 491400032) throw new Error("Incomplete model file.")
      const blob = new Blob(chunks)
      chunks.length = 0
      await engine.loadModel([blob], config)
    }
    model = engine
    cached = cache
  } catch (error) {
    await engine?.exit().catch(() => {})
    signal.throwIfAborted()
    throw new Error("Couldn’t load Qwen. Check connectivity and free storage. " + error.message)
  } finally {
    URL.revokeObjectURL(script)
    URL.revokeObjectURL(wasm)
  }
}

// The device has one inference context. Independent Smithers paths can be in
// flight together, but two generations must never share its token cache.
export function complete({ system, prompt, grammar, limit = 300, signal, cache = false, progress = () => {}, stream = () => {}, fetch = globalThis.fetch }) {
  const job = queue.then(async () => {
    signal.throwIfAborted()
    if (!model) await load(signal, progress, cache, fetch)
    signal.throwIfAborted()
    progress("Reading input…")
    const messages = [{ role: "system", content: system }, { role: "user", content: prompt }]
    const value = await model.createChatCompletion(messages, {
      nPredict: limit, abortSignal: signal, useCache: false,
      sampling: { temp: 0, grammar },
      onNewToken: (_, __, text) => stream(text)
    })
    signal.throwIfAborted()
    if (!value.trim()) throw new Error("The local model returned no text. Shorten the input and retry.")
    return value.trim()
  })
  queue = job.catch(() => {})
  return job
}
