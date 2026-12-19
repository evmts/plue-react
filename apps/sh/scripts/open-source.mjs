import catalog from "./open-source.json" with { type: "json" }

const escape = value => String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;")
const number = n => Number.isSafeInteger(n) && n >= 0 ? n.toLocaleString("en-US") : "—"

// Parentage follows source directories, including intermediate libraries with no npm release.
export function tree(rows) {
  const nodes = new Map(rows.map(row => [row.path, { ...row, children: [] }]))
  if (nodes.size !== rows.length) throw new Error("Duplicate source path")
  const roots = []
  for (const node of nodes.values()) {
    const parts = node.path.split("/")
    if (parts.length === 1) roots.push(node)
    else {
      do { parts.pop() } while (parts.length && !nodes.has(parts.join("/")))
      const parent = nodes.get(parts.join("/"))
      if (!parent) throw new Error("Missing repository for " + node.path)
      parent.children.push(node)
    }
  }
  return roots
}

export function directory({ rows, downloads, start, end, asOf } = catalog) {
  const roots = tree(rows)
  const branch = new Map(roots.map(row => [row.path, row.branch]))
  const table = (items, label) => `<table aria-label="${escape(label)}">
    <thead><tr><th scope="col">Source</th><th scope="col">GitHub stars</th><th scope="col">npm / week</th></tr></thead>
    <tbody>${items.map(row => {
      const [repo, ...parts] = row.path.split("/")
      const link = "https://github.com/smithersai/" + encodeURIComponent(repo)
        + (parts.length ? "/tree/" + [branch.get(repo), ...parts].map(encodeURIComponent).join("/") : "")
      const name = escape(row.name)
      const npm = row.npm && Object.hasOwn(downloads, row.npm)
        ? `<a href="https://www.npmjs.com/package/${escape(row.npm)}" aria-label="${escape(row.npm)} on npm, ${number(downloads[row.npm])} downloads">${number(downloads[row.npm])}</a>`
        : "—"
      const children = row.children.length
      return `<tr data-source="${escape(row.path)}"><th scope="row">
        <a href="${link}">${name}</a>${row.archived ? " (archived)" : ""}
        <small>${escape(row.description)}</small>
        ${children ? `<details><summary aria-label="Packages in ${name}">${children} ${children === 1 ? "package" : "packages"}</summary></details>` : ""}
        </th><td>${number(row.stars)}</td><td>${npm}</td></tr>
        ${children ? `<tr class="nested"><td colspan="3">${table(row.children, "Packages in " + row.name)}</td></tr>` : ""}`
    }).join("")}</tbody></table>`
  return `<p>Browse ${roots.length} <a href="https://github.com/smithersai">Smithers repositories</a> and their packages. Expand a group to see its libraries. Select a name for source code or a download count for npm.</p>
  <p class="note">Public repositories excluding forks · GitHub stars on ${escape(asOf)} · npm downloads from ${escape(start)} through ${escape(end)}. A dash means unavailable or not applicable. Source-only packages and older copies have no download count.</p>
  ${table(roots, "Smithers open source repositories")}`
}
