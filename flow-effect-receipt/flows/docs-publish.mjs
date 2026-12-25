// Publishes Markdown pages to the page store and, when asked, removes pages that no longer exist here.
const keyOf = (path) => path.replace("workspace/", "")

const changesFor = (pages, published, prune) => {
  const uploads = Object.keys(pages).filter((key) => published[key] !== pages[key])
  const removals = prune
    ? Object.keys(published).filter((key) => !(key in pages) && !key.startsWith("docs/legal/"))
    : []
  const manifest = JSON.stringify({ pages: Object.keys(pages).sort(), removed: removals }, null, 2) + "\n"
  return { uploads, removals, manifest }
}

export default {
  name: "docs-publish",
  writes: { local: ["workspace/.publish/**"], store: ["docs/**"] },
  onFailure: "The page store is written first, one page at a time. If it refuses one, earlier pages stay published and the manifest is not written.",

  plan(view) {
    const pages = Object.fromEntries(view.list("workspace/docs").map((path) => [keyOf(path), view.read(path)]))
    const published = Object.fromEntries(view.remoteList("store").map((key) => [key, view.remoteGet("store", key)]))
    const { prune } = JSON.parse(view.read("workspace/publish.json"))
    const { uploads, removals, manifest } = changesFor(pages, published, prune)
    if (uploads.length + removals.length === 0) return []
    const manifestPath = "workspace/.publish/manifest.json"
    return [
      ...uploads.map((path) => ({
        where: "store", path, op: path in published ? "change" : "create", content: pages[path]
      })),
      ...removals.map((path) => ({ where: "store", path, op: "delete" })),
      {
        where: "local", path: manifestPath, content: manifest,
        op: view.exists(manifestPath) ? "change" : "create"
      }
    ]
  },

  async run(io) {
    const pages = {}
    for (const path of await io.list("workspace/docs")) pages[keyOf(path)] = await io.read(path)
    const published = {}
    for (const key of await io.remoteList("store")) published[key] = await io.remoteGet("store", key)
    const { prune } = JSON.parse(await io.read("workspace/publish.json"))
    const { uploads, removals, manifest } = changesFor(pages, published, prune)
    if (uploads.length + removals.length === 0) return
    for (const key of uploads) await io.remotePut("store", key, pages[key])
    for (const key of removals) await io.remoteDelete("store", key)
    await io.write("workspace/.publish/manifest.json", manifest)
  }
}
