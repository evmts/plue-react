import { CopyPrompt, REPO_PROMPT } from "../src/ui/RepoPrompt.ts"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Effect } from "effect"
import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { App, AppMessage, CheckRepositoryAdmission, LoadSession } from "../src/ui/App.ts"
import { ADMISSION_REASON, LOCAL_NO_LIMIT } from "../src/ui/GateView.ts"
import { CI_URL, FLOWS_GUIDE_URL, CI_DESCRIPTION, LANDING_TAGLINE, LANDING_TITLE, PROJECTS } from "../src/ui/LandingView.ts"
import { AppRoute } from "../src/ui/routes.ts"

const indexHtml = readFileSync(new URL("../index.html", import.meta.url), "utf8")
/** Matches text that contains `text` anywhere. */
const containing = (text: string) => new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
const signedOut = { authenticated: false, authMode: "github" as const, quota: null, user: null }

describe("index.html for crawlers and link previews", () => {
  it("uses the homepage tagline for search and social previews", () => {
    expect(indexHtml).toContain(`<title>${LANDING_TITLE}</title>`)
    for (const tag of ['name="description"', 'property="og:description"', 'name="twitter:description"']) {
      expect(indexHtml).toContain(`<meta ${tag} content="${LANDING_TAGLINE}" />`)
    }
    for (const tag of ['property="og:title"', 'name="twitter:title"']) {
      expect(indexHtml).toContain(`<meta ${tag} content="${LANDING_TITLE}" />`)
    }
    expect(indexHtml).not.toContain("Automate maintaining your codebase")
  })

  it("renders the landing copy inside #root before any script runs", () => {
    const root = indexHtml.slice(indexHtml.indexOf('<div id="root">'), indexHtml.indexOf("<script"))
    expect(root).toContain("Optimizing agentic workflows")
    expect(CI_DESCRIPTION).toBe("CI that optimizes itself to your codebase.")
    expect(root).toContain(CI_DESCRIPTION)
    expect(root).toContain(REPO_PROMPT)
    expect(root).toContain(`href="${CI_URL}"`)
    expect(PROJECTS.map(item => item.name)).toEqual(["Smithers CI", "Smithers Flows", "VibeLang", "Smithers Agents", "Smithers Factory", "Open Source"])
    expect(root.match(/class="landing-project"/g)).toHaveLength(6)
    expect(root.split('href="' + CI_URL + '"')).toHaveLength(3)
    for (const { name, href, description } of PROJECTS) {
      expect(root).toContain(`href="${href}"`)
      expect(root).toContain(`<h3>${name}</h3>`)
      expect(root).toContain(description)
    }
    expect(root).not.toMatch(/href="\/(app|host|cloud|smithersai|api|auth)/)
  })
})

describe("landing page", () => {
  for (const info of [signedOut, {
    ...signedOut, authenticated: true, user: { id: "gh:1", login: "ada", role: "user" as const, avatarUrl: "" },
  }]) {
    it(`features Smithers CI and the project directory when signed ${info.authenticated ? "in" : "out"}`, () => {
      Effect.gen(function* () {
        const scene = yield* HtmlScene.make(App, { route: AppRoute.Landing() })
        scene
          .resolve(LoadSession, AppMessage.SessionLoaded({ info }))
          .expectMount(CopyPrompt())
          .expect(HtmlLocator.role("button", { name: "Copy Prompt" })).toExist()
          .expect(HtmlLocator.role("heading", { name: "Smithers" })).toExist()
          .expect(HtmlLocator.role("main")).toHaveText(containing(CI_DESCRIPTION))
          .expect(HtmlLocator.role("link", { name: "Smithers CI · Featured" })).toHaveAttribute("href", CI_URL)
          .expect(HtmlLocator.role("link", { name: "Docs" })).toHaveAttribute("href", "/docs")
          .expect(HtmlLocator.role("link", { name: "Open a sandbox" })).toBeAbsent()
          .expect(HtmlLocator.role("link", { name: "Sign in with GitHub" })).toBeAbsent()
          .expectNone()
        for (const { name, href } of PROJECTS) {
          scene.expect(HtmlLocator.role("link", { name })).toHaveAttribute("href", href)
        }
      }).pipe(Effect.scoped, Effect.runSync)
    })
  }
})

describe("dead-end screens", () => {
  it("explains admission on an unadded repository and keeps the request and local paths", () => {
    Effect.gen(function* () {
      const route = AppRoute.Repo({ params: { org: "pallets", repo: "click" } })
      const scene = yield* HtmlScene.make(App, { route })
      scene
        .resolve(LoadSession, AppMessage.SessionLoaded({ info: signedOut }))
        .resolve(CheckRepositoryAdmission, AppMessage.AdmissionLoaded({ routeVersion: 0, approved: false }))
        .expect(HtmlLocator.role("heading", { name: "pallets/click" })).toHaveText("pallets/click")
        .expect(HtmlLocator.role("main")).toHaveText(containing(ADMISSION_REASON))
        .expect(HtmlLocator.role("button", { name: "Request to add repo" })).toHaveText("Request to add repo")
        .expect(HtmlLocator.role("navigation", { name: "Run locally" })).toHaveText(containing(LOCAL_NO_LIMIT))
        .expect(HtmlLocator.role("link", { name: "smithers-ci" })).toHaveAttribute("href", CI_URL)
        .expect(HtmlLocator.role("link", { name: "Docs" })).toHaveAttribute("href", "/docs")
        .expect(HtmlLocator.role("link", { name: "Smithers" })).toHaveAttribute("href", "/")
    }).pipe(Effect.scoped, Effect.runSync)
  })

  it("labels the signed-out sandbox screen and keeps sign-in first", () => {
    Effect.gen(function* () {
      const scene = yield* HtmlScene.make(App, { route: AppRoute.App() })
      scene
        .resolve(LoadSession, AppMessage.SessionLoaded({ info: signedOut }))
        .expect(HtmlLocator.role("heading", { name: "Terminal sandbox" })).toHaveText("Terminal sandbox")
        .expect(HtmlLocator.role("main")).toHaveText(containing("Hosted Sandbox Preview"))
        .expect(HtmlLocator.role("main")).toHaveText(containing("Sign in with GitHub to open a terminal sandbox."))
        .expect(HtmlLocator.role("link", { name: "Sign in with GitHub" })).toHaveAttribute("href", "/api/auth/sign-in?return=%2Fapp")
        .expect(HtmlLocator.role("link", { name: "Durable flows" })).toHaveAttribute("href", FLOWS_GUIDE_URL)
    }).pipe(Effect.scoped, Effect.runSync)
  })
})
