// The page: forwards each click to the worker and records what the page itself can see.
const params = new URLSearchParams(location.search)
const workerDelay = Number(params.get("workerDelay"))
const blockAfterPost = Number(params.get("blockAfterPost"))

const mainPaint = params.get("mainPaint") === "true"
const mark = document.querySelector("#mark")

const wall = (t) => performance.timeOrigin + t
const spin = (ms) => {
  const end = performance.now() + ms
  while (performance.now() < end) { /* hold the main thread */ }
}

const actions = []
const probes = []
const events = []

// Only what the browser calls an interaction counts towards INP. 16 ms is the lowest threshold allowed.
const collect = (entries) => {
  for (const { name, startTime, duration, interactionId } of entries) {
    if (interactionId) events.push({ name, start: wall(startTime), duration, interactionId })
  }
}
const observer = new PerformanceObserver((list) => collect(list.getEntries()))
observer.observe({ type: "event", buffered: true, durationThreshold: 16 })

const worker = new Worker("/worker.js")
const offscreen = document.querySelector("#view").transferControlToOffscreen()
worker.postMessage({ canvas: offscreen }, [offscreen])
let ready
const workerReady = new Promise((resolve) => { ready = resolve })
worker.onmessage = ({ data }) => {
  if (data.ready) ready()
  else probes.push({ ...data, ackAt: wall(performance.now()) })
}

let id = 0
document.querySelector("#view").addEventListener("click", (event) => {
  id += 1
  actions.push({ id, start: wall(event.timeStamp), handledAt: wall(performance.now()) })
  worker.postMessage({ id, workerDelay })
  // The mark sits on a block's corner, clear of the pixels the id is read from.
  if (mainPaint) mark.style.background = id % 2 ? "#f00" : "#0f0"
  if (blockAfterPost > 0) spin(blockAfterPost)
})

globalThis.fixture = {
  ready: () => workerReady,
  // Returns before blocking, so an input can arrive while the thread is held.
  blockSoon: (ms) => { setTimeout(() => spin(ms), 0) },
  finish: async () => {
    // Event Timing entries are delivered after the next paint.
    await new Promise((resolve) => setTimeout(resolve, 200))
    collect(observer.takeRecords())
    return {
      actions,
      probes,
      events,
      interactionCount: performance.interactionCount ?? null,
      clockSkew: Date.now() - wall(performance.now())
    }
  }
}
