import { lanes, problem, readDraft, reference, sources, walk } from "./flow.mjs"
import { loadStandard } from "./component-library.mjs"
import { esc, icon } from "./icons.mjs"
import { expandSubflows, extractSubflow, isSubflowRef, parseReference, referenceBlock } from "./subflows.mjs"
import { indexNodes } from "./workflow-ops.mjs"

// Each edit makes an immutable local version. A name from a file, link or
// connected agent cannot look up a user's draft. Only a full opaque ID can.
const prefix = "smithers.patterns.child.v1."
export function childLibrary(storage) {
  const expansions = new WeakMap()
  const originals = new WeakMap()
  function load(id) {
    if (!/^[a-f0-9]{32}$/.test(id)) return
    const standard = loadStandard(id)
    if (standard) return standard
    try {
      const raw = storage().getItem(prefix + id)
      if (raw) return readDraft(raw)
    } catch { /* Treat inaccessible or corrupt content as unresolved. */ }
  }
  return {
    load,
    list() {
      const children = []
      try {
        for (const key of Object.keys(storage())) {
          if (!key.startsWith(prefix)) continue
          const id = key.slice(prefix.length)
          const child = load(id)
          if (child) children.push({ id, child })
        }
      } catch { /* Storage is optional until an explicit save. */ }
      return children
    },
    original: step => originals.get(step) ?? step,
    expandedStep(plain, step) {
      return [plain.trigger, ...walk(plain.steps)].find(node => (originals.get(node) ?? node) === step)
    },
    expand(flow) {
      if (![...walk(flow.steps)].some(isSubflowRef)) return flow
      // Revalidate storage on every use. Setup and playback share one
      // assignment identity only while the parent and resolved calls match.
      const plain = expandSubflows(flow, load, originals)
      const revision = JSON.stringify([flow, plain])
      const cached = expansions.get(flow)
      const nodes = [flow.trigger, ...walk(flow.steps)]
      if (cached?.revision === revision && nodes.every((node, i) => cached.nodes[i] === node)) return cached.plain
      expansions.set(flow, { revision, plain, nodes })
      return plain
    },
    save(id, child) {
      if (!/^[a-f0-9]{32}$/.test(id) || load(id) || storage().getItem(prefix + id) !== null) throw new Error("This version already exists. Reopen the editor.")
      storage().setItem(prefix + id, JSON.stringify(child))
    },
    commit({ flow, child, id }) {
      readDraft(JSON.stringify(flow))
      const plain = expandSubflows(flow, key => child && key === id ? child : load(key))
      const issue = problem(plain)
      if (issue) throw new Error(issue)
      if (child) this.save(id, child)
    }
  }
}

export const children = childLibrary(() => localStorage)
const version = () => crypto.randomUUID().replaceAll("-", "")
const option = (value, label, active) =>
  `<option value="${esc(value)}"${active ? " selected" : ""}>${esc(label)}</option>`
const mapping = inputs => [...inputs].map(([param, key]) =>
  `<div><code>{{${esc(key)}}}</code> → ${esc(param)}</div>`).join("") || "<div>Previous result</div>"
const failure = message => `<p role="alert">${esc(message)}</p>`

export function callPanel(step) {
  try {
    const { id, inputs } = parseReference(step)
    const child = children.load(id)
    if (!child) return failure("Subflow unavailable on this device.")
    return `<strong>Subflow · ${esc(child.name)}</strong>
      <section>Inputs${mapping(inputs)}</section>
      <section>Output · ${esc(step.key || child.steps.at(-1).name)}</section>
      <button class="btn" data-action="open-child">${icon("flow")}Open subflow</button>`
  } catch (error) { return failure(error.message) }
}

function instructions(steps, fields, path = "") {
  return steps.map((step, i) => {
    const title = esc(path + (i + 1) + ". " + step.name)
    if (isSubflowRef(step)) return `<strong>${title} · Subflow</strong>`
    const index = fields.push(step) - 1
    return `<label>${title}<textarea data-instruction="${index}" maxlength="${Math.max(6000, step.text.length)}">${esc(step.text)}</textarea></label>` +
      step.lists.map((list, j) => instructions(list, fields, path + lanes(step)[j] + " / ")).join("")
  }).join("")
}

export function subflowEditor({ modal, popup, current, apply }) {
  const find = selector => popup.querySelector(selector)
  function dialog(title, body, label, prepare, preview) {
    const snapshot = JSON.stringify(current())
    modal(`<div class="heading"><h2>${esc(title)}</h2><button data-action="close">${icon("close")}Close</button></div>
      <div class="config">${body}<section data-summary aria-live="polite"></section>
      <p role="alert"></p><button class="btn primary" data-confirm>${label}</button></div>`, "child-editor")
    const confirm = find("[data-confirm]")
    const alert = find('[role="alert"]')
    function check(save) {
      try {
        if (JSON.stringify(current()) !== snapshot) throw new Error("This workflow changed. Reopen the editor.")
        const next = prepare()
        if (save) {
          children.commit(next)
          popup.close()
          apply(next.flow, next.selectedNodeIndex)
        } else if (preview) find("[data-summary]").innerHTML = preview(next)
        alert.textContent = ""
        confirm.disabled = false
      } catch (error) {
        alert.textContent = error.message
        if (preview) find("[data-summary]").replaceChildren()
        confirm.disabled = !save
      }
    }
    find(".config").oninput = () => check(false)
    confirm.onclick = () => check(true)
    check(false)
  }

  function convert(first, last = first) {
    const flow = current(), nodes = indexNodes(flow)
    const start = nodes[first]
    const id = version()
    const ends = nodes.filter(item => item.list === start.list && item.nodeIndex >= first)
    dialog("Convert to subflow",
      `<label>Workflow name<input maxlength="80" value="${esc(start.step.name)}"></label>
      <label>From ${esc(start.step.name)} through<select>${ends.map(({ nodeIndex, step }) =>
        option(nodeIndex, step.name, nodeIndex === last)).join("")}</select></label>`,
      "Convert to subflow", () => extractSubflow(flow, {
        firstNodeIndex: first, lastNodeIndex: Number(find("select").value), id, name: find("input").value
      }), ({ meta, child }) => `<strong>${meta.extractedCount} selected · Inputs</strong>
        <section>${mapping(meta.inputs)}</section><p>Output · ${esc(meta.outputKey || child.steps.at(-1).name)}</p>`)
  }

  function open(index) {
    const flow = structuredClone(current())
    const { step } = indexNodes(flow)[index]
    const call = parseReference(step), child = children.load(call.id)
    if (!child) throw new Error("Subflow unavailable on this device.")
    const fields = [], id = version()
    dialog(child.name, `<section>Inputs${mapping(call.inputs)}</section>
      ${instructions(child.steps, fields)}
      <strong>Output · ${esc(step.key || child.steps.at(-1).name)}</strong>
      <small>Saving creates a new local version for this call only. Other calls keep their original steps.</small>`,
      "Save subflow", () => {
        for (const input of popup.querySelectorAll("[data-instruction]")) fields[input.dataset.instruction].text = input.value
        const issue = problem(child)
        if (issue) throw new Error(issue)
        step.text = referenceBlock({ ...call, name: step.name, id }).text
        return { flow, child, id, selectedNodeIndex: index }
      })
  }

  function reuse(slot) {
    const library = children.list()
    const flow = structuredClone(current()), nodes = indexNodes(flow)
    const owner = indexNodes(current()).find(n => n.step.lists.includes(slot.list))
    const list = owner ? nodes[owner.nodeIndex].step.lists[owner.step.lists.indexOf(slot.list)] : flow.steps
    const call = referenceBlock({ id: "pending", name: "Subflow" })
    list.splice(slot.index, 0, call)
    const selectedNodeIndex = indexNodes(flow).find(n => n.step === call).nodeIndex
    let previous
    dialog("Reuse subflow", `<label>Local version<select data-version>${library.map(({ child, id }, i) =>
      option(i, child.name + " · " + id.slice(0, 6))).join("")}</select></label><div data-mapping></div>`,
      "Add subflow", () => {
        const { id, child } = library[find("[data-version]").value]
        const draft = structuredClone(flow)
        const target = indexNodes(draft)[selectedNodeIndex].step
        const prior = sources(draft, target)
        const params = child.trigger.inputs ?? []
        if (previous !== id) {
          previous = id
          find("[data-mapping]").innerHTML = params.map(param =>
            `<label>${esc(param.label)}<select data-source><option value="">Choose source</option>${[
              ...(draft.trigger.inputs ?? []).map(input => option(input.key, input.label, input.key === param.key)),
              ...prior.map((step, i) => option("@" + i, step.name, step.key === param.key))
            ].join("")}</select></label>`).join("")
        }
        const inputs = [...popup.querySelectorAll("[data-source]")].map(({ value }, i) => {
          if (!value) throw new Error("Choose a source for each input.")
          return [params[i].key, value.startsWith("@") ? reference(draft, prior[value.slice(1)]).slice(2, -2) : value]
        })
        Object.assign(target, referenceBlock({ id, name: child.name, inputs }))
        return { flow: draft, selectedNodeIndex }
      })
  }
  return { convert, open, reuse }
}
