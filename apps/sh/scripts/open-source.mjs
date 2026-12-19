import catalog from "./open-source.json" with { type: "json" }

const escape = value => String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;")
const number = n => n.toLocaleString("en-US")

// Group published packages by their nearest listed source directory.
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
  const packageCount = row => row.children.reduce((count, child) => count + 1 + packageCount(child), 0)
  function weekly(row) {
    if (row.npm) {
      const count = number(downloads[row.npm])
      return `<a href="https://www.npmjs.com/package/${escape(row.npm)}" aria-label="${escape(row.npm)} on npm, ${count} downloads">${count}</a>`
    }
    if (!row.children.length) return "<small>Outside npm</small>"
    const total = totals.get(row.path)
    return `<strong>${number(total)}</strong><small>total</small>`
  }

  // Every listed package has one canonical source and contributes exactly once.
  const totals = new Map()
  const seen = new Set()
  for (const { path, npm } of rows) {
    if (!npm) {
      if (path.includes("/")) throw new Error("Missing npm package for " + path)
      continue
    }
    if (seen.has(npm)) throw new Error("Duplicate npm package " + npm)
    seen.add(npm)
    const count = downloads[npm]
    if (!Number.isSafeInteger(count) || count < 0) throw new Error("Missing weekly downloads for " + npm)
    const repo = path.split("/")[0]
    totals.set(repo, (totals.get(repo) ?? 0) + count)
  }
  for (const repo of roots) {
    if (repo.npm && repo.children.length) throw new Error("List each npm package under " + repo.path)
  }
  const table = (items, label, repositories = false) => `<table aria-label="${escape(label)}">
    <thead><tr><th scope="col">${repositories ? "Project" : "Package"}</th>${repositories ? '<th scope="col">GitHub stars</th>' : ""}<th scope="col">npm / week</th></tr></thead>
    <tbody>${items.map(row => {
      const [repo, ...parts] = row.path.split("/")
      const link = "https://github.com/smithersai/" + encodeURIComponent(repo)
        + (parts.length ? "/tree/" + [branch.get(repo), ...parts].map(encodeURIComponent).join("/") : "")
      const name = escape(row.name)
      const children = packageCount(row)
      return `<tr data-source="${escape(row.path)}"><th scope="row">
        <a href="${link}">${name}</a>
        <small>${escape(row.description)}</small>
        ${children ? `<details><summary aria-label="Packages in ${name}">${children} ${children === 1 ? "package" : "packages"}</summary></details>` : ""}
        </th>${repositories ? `<td>${number(row.stars)}</td>` : ""}<td>${weekly(row)}</td></tr>
        ${children ? `<tr class="nested"><td colspan="${repositories ? 3 : 2}">${table(row.children, "Packages in " + row.name)}</td></tr>` : ""}`
    }).join("")}</tbody></table>`
  return `<p>Selected projects we maintain at <a href="https://github.com/smithersai">Smithers</a>. Expand a project to see its packages. Select a package’s download count to open it on npm.</p>
  <p class="note">Weekly npm downloads cover ${escape(start)} through ${escape(end)}. Project totals add up all listed packages, including dependencies, and can count one install several times. GitHub stars as of ${escape(asOf)}.</p>
  ${table(roots, "Smithers open source repositories", true)}`
}
