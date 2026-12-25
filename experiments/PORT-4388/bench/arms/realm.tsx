/**
 * The best improvement on today's stack for a plugin's own view: the shipped
 * `PresentationRealm` and `GeneratedView`, which the app does not connect to
 * plugins yet, connected. Every change renders the whole view again in a fresh
 * realm, as the realm is built to.
 */
import singlefile from "@jitl/quickjs-singlefile-browser-release-sync"
import { QuickJSVariant } from "@smthrs/harness"
import { GeneratedView, loadPresentationBundle } from "@smthrs/ui"
import { PresentationRealm, ViewCode } from "@smthrs/views"
import { Effect, ManagedRuntime, Layer } from "effect"
import { createRoot } from "react-dom/client"
import type { Run } from "../rows.ts"

/** `run.ts` puts the view's source, and the bounds to raise, here. */
declare global {
  var realmView: string
  var realmLimits: Partial<PresentationRealm.Limits> | undefined
  /** How long each render took, and what stopped it. */
  var realmRenders: Array<{ readonly ms: number; readonly failure?: string }>
}
globalThis.realmRenders = []

let show: (state: { readonly search: string; readonly hang: boolean }) => Promise<void>
let state = { search: "", hang: false }

globalThis.arm = {
  mount: async (into, live, now) => {
    const bundle = await loadPresentationBundle()
    const runtime = ManagedRuntime.make(
      PresentationRealm.layer({ bundle, limits: globalThis.realmLimits }).pipe(
        Layer.provide(QuickJSVariant.layerVariant(singlefile as never))
      )
    )
    const root = createRoot(into)
    const module = await runtime.runPromise(
      Effect.gen(function* () {
        const realm = yield* PresentationRealm.PresentationRealm
        return yield* ViewCode.check(realmView, { components: realm.components })
      })
    )
    show = async (next) => {
      const from = performance.now()
      const result = await runtime.runPromise(
        Effect.gen(function* () {
          const realm = yield* PresentationRealm.PresentationRealm
          return yield* realm.render({
            module,
            props: { runs: live.current() as ReadonlyArray<Run>, now },
            state: next
          })
        }).pipe(Effect.match({ onFailure: (error) => ({ failure: error.message }), onSuccess: (html) => ({ html }) }))
      )
      realmRenders.push({ ms: performance.now() - from, ...("failure" in result ? { failure: result.failure } : {}) })
      if ("html" in result) {
        root.render(
          <GeneratedView
            html={result.html}
            interactions={module.interactions}
            title="Fleet"
            theme="light"
            size="full"
            style={{ height: "100%" }}
            onInteraction={() => undefined}
          />
        )
      }
    }
    live.subscribe(() => void show(state))
    await show(state)
  },
  search: (search) => {
    state = { ...state, search }
    void show(state)
  },
  hang: () => {
    void show({ ...state, hang: true })
  }
}
