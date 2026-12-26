/**
 * A sorted list of slots in chunks of at most 1,024: insert, remove, find and
 * index without moving the whole list. A slot is the engine's number for a row.
 */

const full = 1024

/** Answers less than zero when `left` comes first. Never zero for two different slots. */
export type Compare = (left: number, right: number) => number

interface Chunk {
  readonly slots: Int32Array
  size: number
}

export class Ordered {
  private chunks: Array<Chunk> = []
  size = 0

  /** Replaces the contents with the first `count` of `sorted`, which is already in order. */
  fill(sorted: Int32Array, count: number = sorted.length): void {
    this.chunks = []
    this.size = count
    // Half-full chunks, so the inserts that follow a load do not split each one.
    for (let from = 0; from < count; from += full / 2) {
      const size = Math.min(full / 2, count - from)
      const slots = new Int32Array(full)
      slots.set(sorted.subarray(from, from + size))
      this.chunks.push({ slots, size })
    }
  }

  insert(slot: number, compare: Compare): void {
    this.size += 1
    if (this.chunks.length === 0) {
      const slots = new Int32Array(full)
      slots[0] = slot
      this.chunks.push({ slots, size: 1 })
      return
    }
    const index = Math.min(this.chunkOf(slot, compare), this.chunks.length - 1)
    let chunk = this.chunks[index]!
    let at = within(chunk, slot, compare)
    if (chunk.size === full) {
      const half = full / 2
      const slots = new Int32Array(full)
      slots.set(chunk.slots.subarray(half))
      const next = { slots, size: half }
      chunk.size = half
      this.chunks.splice(index + 1, 0, next)
      if (at > half) {
        chunk = next
        at -= half
      }
    }
    chunk.slots.copyWithin(at + 1, at, chunk.size)
    chunk.slots[at] = slot
    chunk.size += 1
  }

  /** Removes a slot whose sort values are still the ones it was inserted with. */
  remove(slot: number, compare: Compare): void {
    const index = this.chunkOf(slot, compare)
    const chunk = this.chunks[index]
    const at = chunk === undefined ? 0 : within(chunk, slot, compare)
    if (chunk === undefined || chunk.slots[at] !== slot || at >= chunk.size) throw new Error("the slot is not listed")
    chunk.slots.copyWithin(at, at + 1, chunk.size)
    chunk.size -= 1
    this.size -= 1
    if (chunk.size === 0) this.chunks.splice(index, 1)
  }

  at(index: number): number {
    let left = index
    for (const chunk of this.chunks) {
      if (left < chunk.size) return chunk.slots[left]!
      left -= chunk.size
    }
    throw new RangeError("the index is past the end")
  }

  /** Where a listed slot stands. */
  indexOf(slot: number, compare: Compare): number {
    const index = this.chunkOf(slot, compare)
    let before = 0
    for (let position = 0; position < index; position++) before += this.chunks[position]!.size
    return before + within(this.chunks[index]!, slot, compare)
  }

  /** Copies the slots `keep` accepts into `into`, in order, and answers how many. */
  select(keep: (slot: number) => boolean, into: Int32Array): number {
    let count = 0
    for (const { size, slots } of this.chunks) {
      for (let index = 0; index < size; index++) {
        const slot = slots[index]!
        if (keep(slot)) into[count++] = slot
      }
    }
    return count
  }

  /** The first chunk whose last slot does not come before `slot`; one past the end when every one does. */
  private chunkOf(slot: number, compare: Compare): number {
    let low = 0
    let high = this.chunks.length
    while (low < high) {
      const middle = (low + high) >> 1
      const chunk = this.chunks[middle]!
      if (compare(chunk.slots[chunk.size - 1]!, slot) < 0) low = middle + 1
      else high = middle
    }
    return low
  }
}

const within = (chunk: Chunk, slot: number, compare: Compare): number => {
  let low = 0
  let high = chunk.size
  while (low < high) {
    const middle = (low + high) >> 1
    if (compare(chunk.slots[middle]!, slot) < 0) low = middle + 1
    else high = middle
  }
  return low
}
