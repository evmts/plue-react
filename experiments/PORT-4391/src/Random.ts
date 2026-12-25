/** A small seeded generator for schedules and simulations. Not for security. */
export class Random {
  #a: number
  #b: number
  #c: number
  #count = 1

  constructor(seed: string) {
    this.#a = 0x243f6a88
    this.#b = 0x85a308d3
    this.#c = seed.length
    for (let index = 0; index < seed.length; index++) {
      this.#c = (this.#c + seed.charCodeAt(index)) | 0
      this.#step()
    }
    for (let index = 0; index < 12; index++) this.#step()
  }

  #step(): number {
    const sum = (this.#a + this.#b + this.#count++) | 0
    this.#a = this.#b ^ (this.#b >>> 9)
    this.#b = (this.#c + (this.#c << 3)) | 0
    this.#c = ((this.#c << 21) | (this.#c >>> 11)) + sum | 0
    return sum >>> 0
  }

  /** Uniform in the open interval (0, 1). */
  next(): number {
    return (this.#step() + 0.5) / 4294967296
  }

  /** Uniform integer in `[0, size)`. */
  below(size: number): number {
    return Math.floor(this.next() * size)
  }
}
