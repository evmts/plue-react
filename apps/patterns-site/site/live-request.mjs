export const definitions = [
  { id: "simple-workflow", name: "Simple workflow", label: "Name", maxLength: 256 },
  { id: "race-first-to-settle", name: "Race (first to settle)", label: "Text to compress", maxLength: 1024 }
]

export function liveRequest(id, input) {
  const item = definitions.find(entry => entry.id === id)
  if (!item || typeof input !== "string" || !input.trim() || input.length > item.maxLength) {
    throw new Error("Invalid flow or input.")
  }
  return { id, input: id === "simple-workflow" ? input.trim() : input }
}
