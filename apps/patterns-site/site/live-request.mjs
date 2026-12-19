export const definitions = [
  { id: "simple-workflow", name: "Simple workflow", label: "Name", maxLength: 256 },
  { id: "race-first-to-settle", name: "Race (first to settle)", label: "Text to compress", maxLength: 1024 },
  { id: "hedging-first-to-succeed", name: "Hedging (first to succeed)", label: "Base64 archive", maxLength: 4608,
    sample: "C0pNzi9LLUpNUUgrys9VKEosV0hJTctJLEnVAwA=" }
]

export function liveRequest(id, input) {
  const item = definitions.find(entry => entry.id === id)
  if (!item || typeof input !== "string" || !input.trim() || input.length > item.maxLength) {
    throw new Error("Invalid flow or input.")
  }
  return { id, input: id === "simple-workflow" ? input.trim() : input }
}
