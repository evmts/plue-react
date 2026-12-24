// What an edit changed on one component instance, in the words its settings panel uses.
import { describeComponent } from "./components.mjs"
import { isSubflowRef, parseReference } from "./subflows.mjs"

const names = items => items.map(item => item.name).join(", ")
const details = items => items.map(item =>
  [item.name, ...["role", "threshold", "text"].map(key => item[key]).filter(Boolean)].join(" · ")).join("\n")

function show(value, spec, other) {
  if (value === undefined) return ""
  if (typeof value === "boolean") return value ? "On" : "Off"
  if (!Array.isArray(value)) return spec?.options?.find(option => option.value === value)?.label ?? String(value)
  return Array.isArray(other) && names(value) === names(other) ? details(value) : names(value)
}

/** Field changes between two references, or null when either isn't an available component. */
export function componentChanges(before, after, load) {
  if (!isSubflowRef(before) || !isSubflowRef(after)) return null
  let was, now, old, next
  try {
    was = parseReference(before)
    now = parseReference(after)
    old = load(was.id)
    next = load(now.id)
  } catch { return null }
  if (!old?.component || !next?.component) return null
  old = describeComponent(was.id, old)
  next = describeComponent(now.id, next)
  const changes = []
  function compare(group, valueOf, suffix = "") {
    for (const key of new Set([...old[group], ...next[group]].map(item => item.key))) {
      const from = old[group].find(item => item.key === key), to = next[group].find(item => item.key === key)
      const a = valueOf(was, from, key), b = valueOf(now, to, key)
      if (JSON.stringify(a) === JSON.stringify(b)) continue
      changes.push({ field: group + "." + key, label: (to ?? from).label + suffix, before: show(a, from, b), after: show(b, to, a) })
    }
  }
  if (was.id !== now.id) {
    changes.push({ field: "version", label: "version", before: `${old.name} v${old.version}`, after: `${next.name} v${next.version}` })
  }
  const quoted = key => key && "{{" + key + "}}"
  // An unset setting or slot uses the definition's own value, so show that value.
  compare("settings", (call, spec, key) => spec && (call.settings[key] ?? spec.default))
  compare("slots", (call, spec, key) => spec && (call.slots[key] ?? spec.contents))
  compare("inputs", (call, spec, key) => quoted(call.inputs.get(key)))
  compare("outputs", (call, spec, key) => quoted(call.outputs.get(key)), " output")
  return changes
}
