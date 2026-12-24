import { installPanel } from "./onboarding.mjs"
import { liveDefinition } from "./live.mjs"
import { exportTypeScript, flowManifest, installCommand, installPrompt, installTargets, skillBundleZip } from "./codegen.mjs"
import { diagnose, exportSkill, readDraft, walk } from "./flow.mjs"
import { importSkill } from "./import-skill.mjs"
import { icon } from "./icons.mjs"
import { importPanel, linkPanel, preview, requirementsPanel } from "./panels.mjs"
import { patternUrl, shareUrl } from "./share.mjs"

export function download(contents, filename, mime) {
  const url = URL.createObjectURL(new Blob([contents], { type: mime }))
  const link = document.createElement("a")
  link.href = url
  link.download = filename
  document.body.append(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 30000)
}

const count = (n, noun) => `${n} ${noun}${n === 1 ? "" : "s"}`

function facts(flow, { trigger, uses, dependencies }) {
  const refs = Object.values(uses).reduce((n, value) => n + (Array.isArray(value) ? value.length : 1), 0)
  return [
    count([...walk(flow.steps)].length, "step"),
    trigger.on === "manual" ? "Manual trigger" : "Trigger stays inactive",
    refs ? `${refs} reusable ${refs === 1 ? "dependency" : "dependencies"}` : "",
    ...dependencies.services,
    "No code bundled"
  ].filter(Boolean)
}

export function skillFiles({ client, current, load, modal, popup, guide, notify, reportIssue }) {
  let output, active, target = "claude", copyTimer
  const find = selector => popup.querySelector(selector)

  function revealTab(tab) {
    tab?.scrollIntoView?.({ block: "nearest", inline: "nearest" })
  }

  popup.addEventListener("change", event => {
    if (event.target.id !== "skill-agent") return
    show("export", true, event.target.value)
  })

  function show(tab, switchingTarget = false, agent = client()) {
    const flow = current()
    const issue = diagnose(flow)
    if (issue) return reportIssue(issue)
    output = exportSkill(flow)
    // Export opens the prompt to copy. Files are only saved on request.
    active = tab === "export" ? "prompt" : tab
    if (tab === "export") {
      const setup = requirementsPanel(flowManifest(flow))
      modal(installPanel(flow, output.name, installPrompt(flow, agent), agent, setup), "skill-install")
      if (switchingTarget) find("#skill-agent").focus()
      return
    }
    const contents = {
      prompt: () => installPrompt(flow),
      preview: () => output.markdown,
      install: () => installCommand(output, target),
      typescript: () => exportTypeScript(flow),
      trigger: () => JSON.stringify(output.trigger, null, 2)
    }
    const manifest = active === "prompt" ? flowManifest(flow) : null
    modal(
      preview(output, active, contents[active](), target, "", liveDefinition(flow), manifest ? facts(flow, manifest) : [], manifest),
      "preview",
      switchingTarget ? ".pills [aria-pressed=true]" : ".tabs .current"
    )
    revealTab(find(".tabs .current"))
  }

  popup.addEventListener("focusin", event => {
    if (!popup.classList.contains("preview")) return
    const tab = event.target.closest?.(".tabs [role=tab]")
    if (tab) revealTab(tab)
  })

  popup.addEventListener("keydown", event => {
    if (!event.target.matches("[role=tab]")) return
    const tabs = [...popup.querySelectorAll("[role=tab]")]
    const index = tabs.indexOf(event.target)
    const next = { ArrowRight: index + 1, ArrowLeft: index - 1, Home: 0, End: -1 }[event.key]
    if (next === undefined) return
    event.preventDefault()
    tabs.at(next % tabs.length).click()
  })

  function save(contents, filename, mime) {
    download(contents, filename, mime)
    find(".export-status").replaceChildren("Downloaded " + filename)
  }

  async function copy(button) {
    clearTimeout(copyTimer)
    const pre = find("pre")
    try {
      await navigator.clipboard.writeText(pre.textContent)
      if (!pre.isConnected) return
      button.innerHTML = icon("check") + "Copied"
      if (active === "prompt") find(".export-status")?.replaceChildren("Paste it into your coding agent")
    } catch {
      if (!pre.isConnected) return
      const details = pre.closest("details")
      if (details) details.open = true
      pre.focus()
      getSelection().selectAllChildren(pre)
      button.innerHTML = icon("copy") + "Press ⌘/Ctrl+C"
    }
    copyTimer = setTimeout(() => {
      button.innerHTML = icon("copy") + button.title
    }, 2000)
  }

  async function install(button) {
    const status = find(".export-status")
    button.disabled = true
    status.textContent = "Installing…"
    try {
      const draft = current()
      await window.__smithersMcp.installSkill({ ...output, typescript: exportTypeScript(draft), draft })
      status.textContent = "Installed to workspace"
    } catch {
      status.textContent = "Install failed. Try again."
    } finally {
      button.disabled = false
    }
  }

  async function copyLink(url, button) {
    try {
      await navigator.clipboard.writeText(url)
      if (!button) return notify("Share link copied. Stored in the URL hash — nothing is uploaded.")
      button.innerHTML = icon("check", 15) + "Copied link"
      setTimeout(() => { button.innerHTML = icon("link", 15) + "Copy link" }, 2000)
    } catch {
      modal(linkPanel(url), "link-panel")
      find("textarea").select()
    }
  }

  async function openFile(file) {
    if (!file) return
    const dismiss = () => { popup.close(); guide.close() }
    try {
      if (file.size > 4 * 1024 * 1024) throw new Error()
      const raw = (await file.text()).trimStart()
      const draft = file.name.toLowerCase().endsWith(".json") || raw.startsWith("{")
        ? readDraft(raw) : importSkill(raw)
      dismiss()
      load(draft)
    } catch {
      dismiss()
      notify("Choose a valid Smithers Flows JSON draft or SKILL.md under 4 MB.")
    }
  }

  return {
    openFile,
    copyPattern: (card, button) => copyLink(patternUrl(card.name, location.href), button),
    actions: {
      share: async () => {
        try {
          await copyLink(await shareUrl(current(), location.href))
        } catch (error) {
          notify(error.message)
        }
      },
      "import-skill": () => {
        guide.close()
        modal(importPanel(), "import-panel")
      },
      "apply-import-skill": () => {
        try {
          const next = importSkill(find("#skill-import-text").value)
          popup.close()
          load(next)
        } catch (error) {
          find("[role=alert]").textContent = error.message
        }
      },
      ...Object.fromEntries(["export", "prompt", "preview", "trigger", "install", "typescript"].map(tab => [tab, () => show(tab)])),
      ...Object.fromEntries(Object.keys(installTargets).map(key => ["install-target-" + key, () => {
        target = key
        show("install", true)
      }])),
      copy,
      "mcp-install": install,
      "download-zip": () => save(skillBundleZip(output, exportTypeScript(current())), output.name + ".zip", "application/zip"),
      download: () => {
        const file = {
          preview: ["SKILL.md", "text/markdown"],
          typescript: ["flow.ts", "text/typescript"],
          trigger: [output.name + ".trigger.json", "application/json"]
        }[active]
        save(find("pre").textContent, ...file)
      }
    }
  }
}
