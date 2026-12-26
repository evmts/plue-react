import { overlap, earlier } from "./interval.ts"

export interface Slot { from: number; to: number; title?: string }

export function busyMinutes(slots: Slot[], from: number, to: number): number {
  let total = 0
  for (const slot of slots) {
    if (slot.to <= slot.from) continue
    total += overlap(slot.from, slot.to, from, to)
  }
  return total
}

export function nudge(slot: Slot, by: number): Slot {
  return { ...slot, from: earlier(slot.from, by), title: slot.title?.trim() }
}
