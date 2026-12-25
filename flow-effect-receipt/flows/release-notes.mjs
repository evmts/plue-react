// Turns pending change files into a changelog entry, bumps the version and announces the release.
const rank = { patch: 0, minor: 1, major: 2 }

const parse = (text) => {
  const [head, ...body] = text.split("\n\n")
  const field = (name) => head.match(new RegExp(`^${name}: (.*)$`, "m"))?.[1]
  return { bump: field("bump"), draft: field("draft") === "true", note: body.join("\n\n").trim() }
}

const next = (version, bump) => {
  const [major, minor, patch] = version.split(".").map(Number)
  if (bump === "major") return `${major + 1}.0.0`
  return bump === "minor" ? `${major}.${minor + 1}.0` : `${major}.${minor}.${patch + 1}`
}

const release = (names, texts, manifest, changelog) => {
  const ready = names.map((name, i) => ({ name, ...parse(texts[i]) })).filter((change) => !change.draft)
  if (ready.length === 0) return undefined
  const bump = ready.map((change) => change.bump).sort((a, b) => rank[b] - rank[a])[0]
  const version = next(JSON.parse(manifest).version, bump)
  const notes = ready.map((change) => `- ${change.note}\n`).join("")
  return {
    version,
    notes,
    consumed: ready.map((change) => change.name),
    changelog: `## ${version}\n\n${notes}\n${changelog}`,
    manifest: JSON.stringify({ ...JSON.parse(manifest), version }, null, 2) + "\n"
  }
}

export default {
  name: "release-notes",
  writes: { local: ["workspace/CHANGELOG.md", "workspace/package.json", "workspace/changes/**"], registry: ["releases/**"] },
  onFailure: "Local files are written first. If the registry refuses the release, those local changes stay.",

  plan(view) {
    const names = view.list("workspace/changes")
    const texts = names.map((name) => view.read(name))
    const result = release(names, texts, view.read("workspace/package.json"), view.read("workspace/CHANGELOG.md"))
    if (!result) return []
    const effects = [
      { where: "local", path: "workspace/CHANGELOG.md", op: "change", content: result.changelog },
      { where: "local", path: "workspace/package.json", op: "change", content: result.manifest },
      ...result.consumed.map((path) => ({ where: "local", path, op: "delete" }))
    ]
    const key = `releases/${result.version}`
    if (view.remoteGet("registry", key) === undefined) {
      effects.push({ where: "registry", path: key, op: "create", content: result.notes })
    }
    return effects
  },

  async run(io) {
    const names = await io.list("workspace/changes")
    const texts = await Promise.all(names.map((name) => io.read(name)))
    const result = release(names, texts, await io.read("workspace/package.json"), await io.read("workspace/CHANGELOG.md"))
    if (!result) return
    await io.write("workspace/CHANGELOG.md", result.changelog)
    await io.write("workspace/package.json", result.manifest)
    for (const name of result.consumed) await io.remove(name)
    const key = `releases/${result.version}`
    if ((await io.remoteGet("registry", key)) === undefined) await io.remotePut("registry", key, result.notes)
  }
}
