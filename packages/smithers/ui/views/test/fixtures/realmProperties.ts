import { Effect, Exit, Scope } from "effect"
import * as fc from "fast-check"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { PresentationRealm, ViewCode } from "../../src/index.ts"
import { bundle } from "./bundle.ts"
import { unsafeMarkup } from "./markup.ts"
import { components } from "./modules.ts"
import { layerSingleFile } from "./quickjs.ts"

const check = (source: string) => Effect.runSync(Effect.exit(ViewCode.check(source, { components })))

/**
 * Each of three workers checks 100 generated inputs per property and repeats both
 * regression examples. Fast-check counts examples toward numRuns. Keep fresh
 * QuickJS contexts per render and separate the random streams even with a fixed seed.
 */
export const realmProperties = (batch: 1 | 2 | 3) => {
  // Reserve three consecutive seeds per millisecond when no replay seed is supplied.
  const seed = fc.readConfigureGlobal().seed ?? Date.now() * 3
  const runs = { numRuns: 102, seed: seed + batch - 1 }
  describe(`PresentationRealm output, fuzzed (batch ${batch}/3)`, () => {
    let scope: Scope.Closeable
    let realm: PresentationRealm.Realm

    beforeAll(async () => {
      scope = await Effect.runPromise(Scope.make())
      realm = await Effect.runPromise(
        PresentationRealm.make({ bundle: await bundle() }).pipe(Scope.provide(scope), Effect.provide(layerSingleFile))
      )
    }, 60_000)

    afterAll(async () => {
      await Effect.runPromise(Scope.close(scope, Exit.void))
    })

    const element: fc.Arbitrary<string> = fc.letrec<{ node: string }>((tie) => ({
      node: fc.oneof(
        { depthSize: "small", withCrossShrink: true },
        fc.string({ maxLength: 12 }).map((text) => `{${JSON.stringify(text)}}`),
        fc.constant("{props.text}"),
        fc.tuple(
          fc.constantFrom(
            "div",
            "p",
            "span",
            "section",
            "ul",
            "li",
            "table",
            "tbody",
            "tr",
            "td",
            "strong",
            "code",
            "label",
            "svg",
            "g"
          ),
          fc.array(
            fc.constantFrom(
              "className=\"x\"",
              "role=\"note\"",
              "title={props.text}",
              "aria-label={props.text}",
              "data-slot=\"s\""
            ),
            { maxLength: 3 }
          ),
          fc.array(tie("node"), { maxLength: 3 })
        ).map(([tag, attributes, children]) => `<${tag} ${attributes.join(" ")}>${children.join("")}</${tag}>`),
        fc.constantFrom(
          "<input name=\"q\" value={props.text} />",
          "<img alt=\"x\" src=\"data:image/png;base64,AA\" />",
          "<br />"
        )
      )
    })).node

    /** Text that tries to break out of an attribute or a text node. */
    const breakout = fc.oneof(
      fc.string({ unit: "binary", maxLength: 40 }),
      fc.constantFrom(
        "\"><script>alert(1)</script>",
        "' onmouseover='alert(1)",
        "</p><iframe src=//evil>",
        "<img src=x onerror=alert(1)>"
      )
    )

    it("renders nothing a frame would load, run or follow, whatever the props carry", async () => {
      await fc.assert(
        fc.asyncProperty(element, breakout, async (jsx, text) => {
          const exit = check(
            `export default function View({ props }: { props: { text: string } }) { return <div>${jsx}</div> }`
          )
          if (Exit.isFailure(exit)) return
          const html = await Effect.runPromise(realm.render({ module: exit.value, props: { text }, state: null }))
          expect(unsafeMarkup(html)).toBeUndefined()
        }),
        {
          ...runs,
          examples: [
            // Escaped quotes in a text node read like an attribute to a naive scan.
            ["{props.text}", "' onmouseover='alert(1)"],
            ["<p title={props.text}>x</p>", "\"><script>alert(1)</script>"]
          ]
        }
      )
    })

    it("refuses at render time any prop bag a spread smuggles in, or renders it safely", async () => {
      const module = Effect.runSync(ViewCode.check(
        "export default function View({ props }: { props: { attributes: Record<string, string> } }) { return <div {...props.attributes}>x</div> }",
        { components }
      ))
      const key = fc.oneof(
        fc.mixedCase(
          fc.constantFrom(
            "onclick",
            "onerror",
            "href",
            "src",
            "action",
            "formaction",
            "srcset",
            "srcdoc",
            "dangerouslySetInnerHTML"
          )
        ),
        fc.constantFrom("className", "title", "role", "data-x", "style-x")
      )
      await fc.assert(
        fc.asyncProperty(fc.dictionary(key, breakout, { maxKeys: 4 }), async (attributes) => {
          const exit = await Effect.runPromise(
            Effect.exit(realm.render({ module, props: { attributes }, state: null }))
          )
          if (Exit.isSuccess(exit)) expect(unsafeMarkup(exit.value)).toBeUndefined()
        }),
        {
          ...runs,
          examples: [
            [{ className: "<img src=x onerror=alert(1)>" }],
            [{ OnClick: "alert(1)", hReF: "javascript:alert(1)" }]
          ]
        }
      )
    })
  })
}
