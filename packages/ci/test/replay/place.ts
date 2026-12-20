/** A home and a temporary directory for a step a test starts on its own, with no jail. */
import { mkdirSync, mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Confined, Way } from "../../src/replay/Confine.vibe"
import { hooksDirectory } from "../../src/replay/Environment.ts"
import { probeWith } from "../../src/replay/Jail.ts"

/** Match the profile a replay chooses with this environment, including operator overrides. */
export const offlineMac = (env: NodeJS.ProcessEnv = process.env): boolean => {
  if (process.platform !== "darwin") return false
  const access = probeWith(env)
  return "mac" in access && access.mac === true
}

/** Why the tests that watch a step through a file outside its copy run it with no jail. */
export const watched = "the test reads what a step wrote outside its copy"

/**
 * Says this machine cannot jail a step, as a machine without bubblewrap does.
 *
 * @throws {never}
 */
export const unconfined = () => ({ refusal: watched, trustedRepository: true })

/** The place of one way under `work`, made, with no jail: where the replay itself puts it. */
export const placeIn = (work: string, way: Way = "normal"): Confined => {
  const home = join(work, "home", way)
  const tmp = join(work, "tmp", way)
  mkdirSync(home, { recursive: true })
  mkdirSync(tmp, { recursive: true })
  return {
    home,
    tmp,
    guard: join(work, "guard"),
    template: join(work, "home", "template"),
    links: [],
    hooks: join(work, hooksDirectory),
    daemon: {},
    jail: undefined
  }
}

/** A fresh place under the system temporary directory. */
export const makePlace = (): Confined => placeIn(mkdtempSync(join(tmpdir(), "replay-place-")))
