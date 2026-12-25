/** The candidate: `demo/fleet.plugin.json`, through the package's own loader, drawn by the host. */
import { Bind, Load, Manifest, When } from "@smthrs/plugin"
import { Effect, Result } from "effect"
import plugin from "../../demo/fleet.plugin.json"
import { install } from "../../src/install.ts"
import { styles } from "../../src/styles.ts"
import { draw } from "../../src/view.ts"
import { hostFacts } from "../facts.ts"

/** `run.ts` may put another manifest here. */
declare global {
  var manifest: unknown
}

/** What the page's host was asked to run: the flow and the args the package's `Bind` filled. */
export const dispatched: Array<{ readonly flow: string; readonly args: unknown }> = []
/** The rows the person moved onto. */
export const selected: Array<string> = []

globalThis.arm = {
  mount: async (into, live, now) => {
    const facts = hostFacts(Manifest.PLUGIN_API)
    const loaded = await Effect.runPromise(
      Load.load(facts, [{ tier: "repository", manifest: globalThis.manifest ?? plugin }])
    )
    if (loaded.refused.length > 0) throw new Error(JSON.stringify(loaded.refused))
    const { installed, refused } = install(loaded.contributions.views, facts.queries)
    if (refused.length > 0) throw new Error(JSON.stringify(refused))
    const { program, schema, view } = installed[0]!
    const events = loaded.contributions.views[0]!.events
    const enter = loaded.contributions.keybindings.find((binding) => binding.key === "enter")
    document.head.append(Object.assign(document.createElement("style"), { textContent: styles }))
    const close = draw(into, program, schema, live, {
      title: view.title,
      origin: `${view.tier} plugin`,
      now: () => now,
      select: (key) => void selected.push(key),
      press: (_key, item) => {
        if (enter === undefined || !("event" in enter)) return
        if (!When.evaluate(enter.when, { view: view.id, item, focusInput: false })) return
        const event = events.find(({ name }) => name === enter.event)
        if (event === undefined || !("flow" in event)) return
        const args = Bind.bind(event.args, { item, event: {} })
        if (Result.isSuccess(args)) dispatched.push({ flow: event.flow, args: args.success })
      }
    })
    Object.assign(globalThis, { dispatched, selected, close })
  },
  search: (text) => {
    const input = document.querySelector<HTMLInputElement>(".live-search")!
    input.value = text
    input.dispatchEvent(new Event("input"))
  }
}
