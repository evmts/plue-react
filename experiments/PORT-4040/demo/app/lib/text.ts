import { MAX_TITLE } from "./limits.ts"

export const clip = (text: string): string => text.length > MAX_TITLE ? `${text.slice(0, MAX_TITLE)}...` : text

export const plural = (count: number, word: string): string => count === 1 ? `1 ${word}` : `${count} ${word}s`

export const shout = (text: string): string => text.toUpperCase()
