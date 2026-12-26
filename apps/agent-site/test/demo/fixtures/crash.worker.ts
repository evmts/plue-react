self.addEventListener("message", () => {
  self.postMessage({ type: "text", id: "run", text: "Hello." })
  throw new Error("crash")
})
