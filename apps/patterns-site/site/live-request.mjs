export const definitions = [
  { id: "simple-workflow", name: "Simple workflow", label: "Name", maxLength: 256 }
]

export function liveRequest(id, input) {
  const item = definitions.find(entry => entry.id === id)
  if (!item || typeof input !== "string" || !input.trim() || input.length > item.maxLength) {
    throw new Error("Invalid flow or input.")
  }
  return { id, input: input.trim() }
}
