const seed = crypto.getRandomValues(new Uint32Array(1))[0]
export const next = () => seed + 1
