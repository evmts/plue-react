import { Mount } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { Effect } from "effect"
import claude from "../../../../packages/ci/scripts/site/tools/claude-code.svg"
import openai from "../../../../packages/ci/scripts/site/tools/openai.svg"
import pi from "../../../../packages/ci/scripts/site/tools/pi.svg"
import opencode from "../../../../packages/ci/scripts/site/tools/opencode.svg"
import "./repoPrompt.css"

const question = "How could Smithers help this repo?"
export const REPO_PROMPT = `${question}
Give read-only advice. Don't install anything, edit files, or upload repo contents.
Inspect local workflows and scripts. Consult https://smithers.sh/llms.txt. Consider Smithers CI first, then other Smithers tools if they fit better.
Cite specific files for one concrete before-and-after example. Suggest the smallest worthwhile trial and how to judge it. If nothing fits, say why.`

// Match the CI site's copy.js, scoped to each landing page mount.
export const CopyPrompt = Mount.make("CopyPrompt", {}, (root: HTMLDivElement) =>
  Effect.callback<never>(() => {
    const button = root.querySelector("button")!
    const status = button.querySelector("[aria-live]")!
    const preview = root.querySelector("details")!
    const hint = root.querySelector("summary")!
    const prompt = root.querySelector("p")!
    const excerpt = matchMedia("(hover: hover)").matches ? `“ ${question}… ”` : "Preview prompt"
    let reset: number | undefined
    let attempt = 0
    hint.textContent = excerpt

    function dismiss(event: KeyboardEvent) {
      if (event.key === "Escape" && preview.open) {
        preview.open = false
        hint.focus()
      }
    }

    async function copy() {
      const current = ++attempt
      window.clearTimeout(reset)
      let copied = false
      try {
        await navigator.clipboard.writeText(REPO_PROMPT)
        copied = true
      } catch {
        // Browsers may deny clipboard permission or omit the API altogether.
      }
      if (current !== attempt) return
      if (!copied) {
        preview.open = true
        window.getSelection()?.selectAllChildren(prompt)
      }
      button.classList.toggle("manual", !copied)
      hint.classList.toggle("copied", copied)
      hint.textContent = copied ? "✓ Paste into your coding agent" : "Preview prompt"
      status.textContent = copied ? "Copied" : "Selected · copy manually"
      window.dispatchEvent(new Event(copied ? "smithers:prompt_copy" : "smithers:copy_fallback"))
      reset = window.setTimeout(() => {
        button.classList.remove("manual")
        hint.classList.remove("copied")
        hint.textContent = excerpt
        status.textContent = "Copy Prompt"
      }, 2500)
    }

    root.addEventListener("keydown", dismiss)
    button.addEventListener("click", copy)
    return Effect.sync(() => {
      ++attempt
      window.clearTimeout(reset)
      root.removeEventListener("keydown", dismiss)
      button.removeEventListener("click", copy)
    })
  }))

export const renderRepoPrompt = <Msg>(h: Html.H<Msg>) =>
  h.div.class("repo-prompt").children(
    h.h2.children("How could Smithers help your repo?"),
    h.div.class("prompt").onMount(CopyPrompt()).children(
      h.button.attr("type", "button").children(
        h.span.class("agents").attr("aria-hidden", "true").children(
          [claude, openai, pi, opencode].map(src => h.img.key(src).attr("src", src).attr("alt", "")),
        ),
        h.span.attr("aria-live", "polite").children("Copy Prompt"),
      ),
      h.details.children(
        h.summary.attr("aria-label", "Preview prompt").children("Preview prompt"),
        h.p.children(REPO_PROMPT),
      ),
    ),
  )
