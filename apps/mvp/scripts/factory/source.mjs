/** Browse a committed tree only. Paths are map keys, never filesystem paths or Git revision arguments. */
export function sourceBrowser(git, head, remote) {
  let cached
  function index(base) {
    const entries = new Map([["", { path: "", kind: "tree", children: [] }]])
    const languages = new Map()
    const types = {
      ts: "TypeScript",
      tsx: "TypeScript",
      js: "JavaScript",
      mjs: "JavaScript",
      rs: "Rust",
      go: "Go",
      py: "Python",
      vibe: "VibeLang",
      css: "CSS",
      html: "HTML",
      sh: "Shell",
      lean: "Lean",
      zig: "Zig"
    }
    for (const item of git("ls-tree", "-rtzl", base).split("\0")) {
      const match = item.match(/^(\d+) (tree|blob|commit) ([0-9a-f]+)\s+(-|\d+)\t(.+)$/s)
      if (!match) continue
      const [, mode, kind, oid, size, path] = match
      const parent = path.slice(0, Math.max(0, path.lastIndexOf("/")))
      const child = { path, kind, oid, bytes: Number(size) || 0 }
      if (kind === "tree") child.children = []
      entries.set(path, child)
      entries.get(parent).children.push(path)
      const ext = path.split(".").at(-1)
      if (mode.startsWith("100") && Object.hasOwn(types, ext)) {
        const lang = types[ext]
        languages.set(lang, (languages.get(lang) ?? 0) + child.bytes)
      }
    }
    const latest = new Map()
    // Bound the history scan. Older entries simply omit their last-touch label.
    const shallow = git("rev-parse", "--is-shallow-repository").trim() === "true"
    let log = ""
    try {
      log = git(
        "log",
        "-1000",
        "--first-parent",
        "-z",
        "--format=%x00%H%x09%ct%x09%P%x09%an%x09%s",
        "--no-renames",
        "--name-only",
        base
      )
    } catch {
      /* Large histories can exceed the host's output limit. The tree remains readable. */
    }
    // The extra NUL marks commit boundaries. -z keeps paths literal, including newlines.
    for (const block of log.slice(1).split("\0\0")) {
      const [line, ...paths] = block.split("\0")
      if (paths.length) paths[0] = paths[0].replace(/^\n/, "")
      const [sha, stamp, parents, author, ...subject] = line.split("\t")
      if (!parents && shallow) continue
      const commit = { sha, author, at: Number(stamp) * 1000, title: subject.join(" ") }
      for (let path of paths) {
        while (path && !latest.has(path)) {
          if (entries.has(path)) latest.set(path, commit)
          path = path.slice(0, Math.max(0, path.lastIndexOf("/")))
        }
      }
    }
    const branch =
      git("branch", "--show-current").trim() ||
      (git(
        "for-each-ref",
        "--points-at=" + base,
        "--format=%(refname)",
        "refs/remotes/origin/main",
        "refs/heads/main"
      ).trim()
        ? "main"
        : "")
    let about = {}
    try {
      const pkg = entries.get("package.json")
      if (pkg?.kind === "blob" && pkg.bytes <= 524288) {
        const { description, license } = JSON.parse(git("cat-file", "blob", pkg.oid))
        about = {
          description: typeof description === "string" ? description.slice(0, 350) : "",
          license: typeof license === "string" ? license.slice(0, 50) : ""
        }
      }
    } catch {
      /* Optional package metadata. */
    }
    return { base, entries, latest, branch, about, languages: [...languages].sort((a, b) => b[1] - a[1]) }
  }
  const slug = remote.match(
    /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?$/
  )?.[1]
  const github = slug && !slug.split("/").some((p) => p === "." || p === "..") ? "https://github.com/" + slug : ""
  function browse(path = "", base = head(), query) {
    if (base !== head()) throw new Error("Repository moved. Reload to view its current source.")
    if (cached?.base !== base) cached = index(base)
    const { entries, latest, branch, about, languages } = cached
    if (typeof query === "string") {
      const term = query.toLowerCase()
      const matches = []
      for (const [name, item] of entries) {
        if (item.kind === "blob" && name.toLowerCase().includes(term)) matches.push(name)
        if (matches.length === 50) break
      }
      return { base, matches }
    }
    const node = entries.get(path)
    if (!node) throw new Error("Path not found in this commit")
    const info = (key) => {
      const { children, ...item } = entries.get(key)
      return { ...item, commit: latest.get(key) }
    }
    const result = { ...info(path), base, branch, github, about, languages }
    if (node.kind === "tree") {
      const children = node.children.map(info)
      return {
        ...result,
        children: children.sort(
          (a, b) => Number(b.kind === "tree") - Number(a.kind === "tree") || a.path.localeCompare(b.path, "en")
        )
      }
    }
    if (node.kind !== "blob" || node.bytes > 524288)
      return { ...result, notice: "Preview unavailable for submodules and files larger than 512 KiB." }
    const text = git("cat-file", "blob", node.oid)
    return text.includes("\0") ? { ...result, notice: "Binary file" } : { ...result, text }
  }
  return { github, browse }
}
