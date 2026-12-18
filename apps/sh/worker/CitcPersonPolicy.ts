import { Effect } from "effect"
import { HubPermissionError } from "./citc/Errors.ts"
import type { HubService } from "./citc/Hub.ts"

/** Hosted HTTP policy only. Actor-bound person intent is supplied by the authenticated Router. */
export const personGuardedCitcHub = (hub: HubService, personActor?: string, isTrustedOwner: (owner: string) => boolean = () => false): HubService => {
  const requirePerson = (actor: string, repo: string) => personActor !== undefined && actor === personActor
    ? Effect.void
    : Effect.fail(new HubPermissionError({ actor, repo, action: "land", message: "person_only" }))
  const requireDefaultRefPerson = (actor: string, repoId: string, ref: string) => Effect.gen(function* () {
    const repo = yield* hub.getRepo(actor, repoId).pipe(
      Effect.catch(() => Effect.succeed(undefined)),
    )
    // A missing/inaccessible repo is rejected by the normal admission/ACL service below.
    if (repo && ref === repo.defaultBranch) {
      yield* requirePerson(actor, repoId)
      return { sandboxId: `main-${repo.org}-${repo.name}`, isTrustedOwner }
    }
    return undefined
  })
  return {
    ...hub,
    commit: (input) => Effect.gen(function* () {
      const sharedMain = yield* requireDefaultRefPerson(input.actor, input.repoId, input.targetRef)
      return yield* hub.commit({ ...input, ...(sharedMain ? { sharedMain } : {}) })
    }),
    landStack: (input) => Effect.gen(function* () {
      yield* requirePerson(input.actor, input.repoId)
      const stack = yield* hub.getStack(input.actor, input.repoId, input.stackId)
      const sharedMain = yield* requireDefaultRefPerson(input.actor, input.repoId, stack.baseRef)
      return yield* hub.landStack({ ...input, ...(sharedMain ? { sharedMain } : {}) })
    }),
    landChangeset: (input) => requirePerson(input.actor, input.repoId).pipe(Effect.andThen(hub.landChangeset(input))),
    syncFromPeer: (input) => Effect.gen(function* () {
      const sharedMain = yield* requireDefaultRefPerson(input.actor, input.repoId, input.ref)
      return yield* hub.syncFromPeer({ ...input, ...(sharedMain ? { sharedMain } : {}) })
    }),
  }
}
