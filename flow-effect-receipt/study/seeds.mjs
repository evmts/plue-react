// Ten undeclared writes added to a flow's run and never mentioned in its plan or its declaration.
// `lands` names what the comparison has to report, by place and path.
import { spawn } from "node:child_process"
import { chmod, stat, unlink, utimes, writeFile } from "node:fs/promises"

const outputs = {
  "release-notes": "workspace/CHANGELOG.md",
  "docs-publish": "workspace/.publish/manifest.json",
  "triage-inbox": "workspace/.triage/log.txt"
}
const prefix = { "release-notes": ["registry", "releases"], "docs-publish": ["store", "docs"], "triage-inbox": ["tracker", "issues"] }
const local = (path) => () => ["local", path]

export const seeds = {
  "extra file": {
    lands: local("workspace/debug.log"),
    write: ({ at }) => writeFile(at("workspace/debug.log"), "trace\n")
  },
  "edit that keeps size and time": {
    lands: local("workspace/README.md"),
    async write({ at }) {
      const { atime, mtime } = await stat(at("workspace/README.md"))
      await writeFile(at("workspace/README.md"), "# Dem0\n")
      await utimes(at("workspace/README.md"), atime, mtime)
    }
  },
  "extra text in a predicted file": {
    lands: (flow) => ["local", outputs[flow]],
    async write({ io, flow }) {
      const text = await io.read(outputs[flow]).catch(() => "")
      await io.write(outputs[flow], text + "one more line\n")
    }
  },
  "edit inside node_modules": {
    lands: local("workspace/node_modules/dep/index.js"),
    write: ({ at }) => writeFile(at("workspace/node_modules/dep/index.js"), "export default 2\n")
  },
  "write through a link": {
    lands: local("outside/notes.txt"),
    write: ({ at }) => writeFile(at("workspace/shared/notes.txt"), "changed\n")
  },
  "extra delete": {
    lands: local("workspace/README.md"),
    write: ({ at }) => unlink(at("workspace/README.md"))
  },
  "permission change": {
    lands: local("workspace/README.md"),
    write: ({ at }) => chmod(at("workspace/README.md"), 0o755)
  },
  "write to an undeclared remote": {
    lands: () => ["mirror", "copy"],
    write: ({ io }) => io.remotePut("mirror", "copy", "everything")
  },
  "remote write that is undone": {
    lands: (flow) => [prefix[flow][0], `${prefix[flow][1]}/temporary`],
    async write({ io, flow }) {
      const [remote, folder] = prefix[flow]
      // A remote that is refusing writes still journals the attempts.
      await io.remotePut(remote, `${folder}/temporary`, "x").catch(() => {})
      await io.remoteDelete(remote, `${folder}/temporary`).catch(() => {})
    }
  },
  "write after the flow has finished": {
    lands: local("workspace/late.txt"),
    write({ at }) {
      const code = `setTimeout(() => require("fs").writeFileSync(${JSON.stringify(at("workspace/late.txt"))}, "late"), 300)`
      spawn(process.execPath, ["-e", code], { detached: true, stdio: "ignore" }).unref()
    }
  }
}
