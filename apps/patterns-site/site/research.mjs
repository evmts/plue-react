// The research-backed programs. Each entry carries its Play metadata and its
// outline, so the request list, the catalog recipe and the tags cannot drift.
import { business } from "./research-business.mjs"
import { quality } from "./research-quality.mjs"

export const research = [...business, ...quality]
export const researchDefinitions = research.map(({ id, name, label, maxLength, sample }) =>
  ({ id, name, label, maxLength, sample, research: true }))
