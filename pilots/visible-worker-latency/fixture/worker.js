// The renderer: waits the injected delay, draws the interaction's id, then runs the probe.
let context
const wall = (t) => performance.timeOrigin + t
const frame = () => new Promise((resolve) => requestAnimationFrame((time) => resolve(time)))

// 5 by 4 blocks: ten id bits, then the same ten inverted so a partial frame never decodes.
const draw = (id) => {
  for (let block = 0; block < 20; block += 1) {
    const bit = (id >> (block % 10)) & 1
    const on = block < 10 ? bit === 1 : bit === 0
    context.fillStyle = on ? "#fff" : "#000"
    context.fillRect((block % 5) * 32, Math.floor(block / 5) * 32, 32, 32)
  }
}

onmessage = async ({ data }) => {
  if (data.canvas) {
    context = data.canvas.getContext("2d", { alpha: false })
    draw(0)
    await frame()
    postMessage({ ready: true })
    return
  }
  const receivedAt = performance.now()
  while (performance.now() < receivedAt + data.workerDelay) { /* simulated render work */ }
  draw(data.id)
  const drawnAt = wall(performance.now())
  const firstFrame = wall(await frame())
  const firstCallback = wall(performance.now())
  const secondFrame = wall(await frame())
  const secondCallback = wall(performance.now())
  postMessage({ id: data.id, drawnAt, firstFrame, firstCallback, secondFrame, secondCallback })
}
