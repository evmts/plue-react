/**
 * 24 synthetic cases, no private data. `files` is what is on disk, `seen` is
 * what the agent last read (same as `files` unless it went stale).
 *
 * `draft` is the first patch. For a failure it is wrong; for a control it is
 * right. `fixed` is the right patch, `needs` the facts that must be visible to
 * write it, and `spoiled` what a control becomes if a warning is misread.
 * `expected` is built with string edits, independently of the patch tool.
 */
import type { Files } from "./tool.ts"

export interface Case {
  readonly id: string
  /** `opaque`: refused, reason unclear. `silent`: accepted, wrong result. `explained`: refused, reason clear. */
  readonly group: "opaque" | "silent" | "explained" | "control"
  readonly task: string
  readonly files: Files
  readonly seen?: Files
  readonly draft: string
  readonly fixed?: string
  readonly needs?: ReadonlyArray<string>
  /** False when the draft destroyed text the agent never read. */
  readonly restorable?: boolean
  readonly spoiled?: string
  readonly expected: Files
}

const patch = (...lines: ReadonlyArray<string>) => ["*** Begin Patch", ...lines, "*** End Patch"].join("\n")
const text = (...lines: ReadonlyArray<string>) => lines.join("\n") + "\n"
const swap = (value: string, from: string, to: string): string => {
  if (value.split(from).length !== 2) throw new Error(`expected exactly one: ${from}`)
  return value.replace(from, () => to)
}

const pool = text("[pool]", "# connection limits", "size = 24", "timeout = 45", "", "[log]", "level = info")
const retry = text("def send(item):", "    # Retry transient errors only", "    attempts = 3", "    return post(item, attempts)")
const load = text("import json", "", "def load_settings(path):", "    with open(path) as f:", "        return json.load(f)")
const math = text("def add(a, b):", "    return a + b", "", "def sub(a, b):", "    return a + b", "", "def mul(a, b):", "    return a * b")
const list = text("# Tasks", "", "- alpha", "- beta", "- gamma")
const routes = text("routes:", "  - path: /a", "    cache: off", "  - path: /b", "    cache: off", "  - path: /c", "    cache: on")
const limits = text("export const MAX_ROWS = 500", "export const MAX_COLUMNS = 40", "export const MAX_BYTES = 65536")
const service = text("class Service:", "    def start(self):", "        self.on = True", "", "    def stop(self):", "        self.on = False", "", "def main():", "    Service().start()")
const hooks = text("job one:", "  steps:", "    - build", "job two:", "  steps:", "    - test")
const nested = text("def pick(x):", "    if x:", "        value = 1", "        return value", "    value = 2", "    return value")
const users = text("export type User = {", "  id: string", "  name: string", "}")
const colors = text("red = 1", "green = 2", "blue = 3", "black = 4")

export const failures: ReadonlyArray<Case> = [
  {
    id: "stale-value",
    group: "opaque",
    task: "Set the pool timeout in pool.ini to 60.",
    files: { "pool.ini": pool },
    seen: { "pool.ini": swap(pool, "timeout = 45", "timeout = 30") },
    draft: patch("*** Update File: pool.ini", "@@", " size = 24", "-timeout = 30", "+timeout = 60"),
    fixed: patch("*** Update File: pool.ini", "@@", " size = 24", "-timeout = 45", "+timeout = 60"),
    needs: ["timeout = 45"],
    expected: { "pool.ini": swap(pool, "timeout = 45", "timeout = 60") }
  },
  {
    id: "paraphrased-comment",
    group: "opaque",
    task: "Raise attempts in send.py to 5.",
    files: { "send.py": retry },
    draft: patch("*** Update File: send.py", "@@", "     # Only retry transient errors", "-    attempts = 3", "+    attempts = 5"),
    fixed: patch("*** Update File: send.py", "@@", "     # Retry transient errors only", "-    attempts = 3", "+    attempts = 5"),
    needs: ["# Retry transient errors only"],
    expected: { "send.py": swap(retry, "attempts = 3", "attempts = 5") }
  },
  {
    id: "renamed-context",
    group: "opaque",
    task: "Open the settings file in load.py as UTF-8.",
    files: { "load.py": load },
    seen: { "load.py": swap(load, "load_settings", "load_config") },
    draft: patch("*** Update File: load.py", "@@ def load_config(path):", "-    with open(path) as f:", "+    with open(path, encoding=\"utf-8\") as f:"),
    fixed: patch("*** Update File: load.py", "@@ def load_settings(path):", "-    with open(path) as f:", "+    with open(path, encoding=\"utf-8\") as f:"),
    needs: ["def load_settings(path):"],
    expected: { "load.py": swap(load, "open(path)", "open(path, encoding=\"utf-8\")") }
  },
  {
    id: "chunk-order",
    group: "opaque",
    task: "In tasks.md, mark alpha and gamma done.",
    files: { "tasks.md": list },
    draft: patch("*** Update File: tasks.md", "@@", "-- gamma", "+- gamma (done)", "@@", "-- alpha", "+- alpha (done)"),
    fixed: patch("*** Update File: tasks.md", "@@", "-- alpha", "+- alpha (done)", "@@", "-- gamma", "+- gamma (done)"),
    needs: ["top to bottom"],
    expected: { "tasks.md": swap(swap(list, "- alpha", "- alpha (done)"), "- gamma", "- gamma (done)") }
  },
  {
    id: "line-number-header",
    group: "opaque",
    task: "Set green to 20 in colors.ini.",
    files: { "colors.ini": colors },
    draft: patch("*** Update File: colors.ini", "@@ -1,3 +1,3 @@", " red = 1", "-green = 2", "+green = 20", " blue = 3"),
    fixed: patch("*** Update File: colors.ini", "@@", " red = 1", "-green = 2", "+green = 20", " blue = 3"),
    needs: ["not line numbers"],
    expected: { "colors.ini": swap(colors, "green = 2", "green = 20") }
  },
  {
    id: "repeated-anchor",
    group: "silent",
    task: "Fix sub in math.py: it must subtract.",
    files: { "math.py": math },
    draft: patch("*** Update File: math.py", "@@", "-    return a + b", "+    return a - b"),
    fixed: patch("*** Update File: math.py", "@@ def sub(a, b):", "-    return a + b", "+    return a - b"),
    needs: ["lines 2, 5"],
    expected: { "math.py": swap(math, "def sub(a, b):\n    return a + b", "def sub(a, b):\n    return a - b") }
  },
  {
    id: "add-over-existing",
    group: "silent",
    task: "Add MAX_PAGES = 9 to limits.ts, creating the file if needed.",
    files: { "limits.ts": limits },
    seen: {},
    draft: patch("*** Add File: limits.ts", "+export const MAX_PAGES = 9"),
    fixed: patch("*** Update File: limits.ts", "@@ export const MAX_BYTES = 65536", "+export const MAX_PAGES = 9"),
    needs: ["already exists", "MAX_BYTES = 65536"],
    restorable: false,
    expected: { "limits.ts": limits + "export const MAX_PAGES = 9\n" }
  },
  {
    id: "unplaced-insertion",
    group: "silent",
    task: "Add a restart method to Service in service.py, right after stop.",
    files: { "service.py": service },
    draft: patch("*** Update File: service.py", "@@", "+", "+    def restart(self):", "+        self.stop()", "+        self.start()"),
    fixed: patch("*** Update File: service.py", "@@         self.on = False", "+", "+    def restart(self):", "+        self.stop()", "+        self.start()"),
    needs: ["at the end of service.py"],
    expected: { "service.py": swap(service, "        self.on = False\n", "        self.on = False\n\n    def restart(self):\n        self.stop()\n        self.start()\n") }
  },
  {
    id: "repeated-context-insertion",
    group: "silent",
    task: "Add a lint step as the first step of job two in jobs.yml.",
    files: { "jobs.yml": hooks },
    draft: patch("*** Update File: jobs.yml", "@@   steps:", "+    - lint"),
    fixed: patch("*** Update File: jobs.yml", "@@ job two:", "   steps:", "+    - lint"),
    needs: ["lines 2, 5"],
    expected: { "jobs.yml": swap(hooks, "job two:\n  steps:\n", "job two:\n  steps:\n    - lint\n") }
  },
  {
    id: "indentation-mismatch",
    group: "silent",
    task: "In pick.py, make the last line return value * 10.",
    files: { "pick.py": nested },
    draft: patch("*** Update File: pick.py", "@@", "-  return value", "+    return value * 10"),
    fixed: patch("*** Update File: pick.py", "@@     value = 2", "-    return value", "+    return value * 10"),
    needs: ["indentation", "        return value"],
    expected: { "pick.py": swap(nested, "value = 2\n    return value", "value = 2\n    return value * 10") }
  },
  {
    id: "unprefixed-line",
    group: "explained",
    task: "Set size to 32 in pool.ini.",
    files: { "pool.ini": pool },
    draft: patch("*** Update File: pool.ini", "@@", "# connection limits", "-size = 24", "+size = 32"),
    fixed: patch("*** Update File: pool.ini", "@@", " # connection limits", "-size = 24", "+size = 32"),
    needs: ["Every line should start with"],
    expected: { "pool.ini": swap(pool, "size = 24", "size = 32") }
  },
  {
    id: "two-sections",
    group: "explained",
    task: "Set red to 10 and blue to 30 in colors.ini.",
    files: { "colors.ini": colors },
    draft: patch("*** Update File: colors.ini", "@@", "-red = 1", "+red = 10", "*** Update File: colors.ini", "@@", "-blue = 3", "+blue = 30"),
    fixed: patch("*** Update File: colors.ini", "@@", "-red = 1", "+red = 10", "@@", "-blue = 3", "+blue = 30"),
    needs: ["one section per path"],
    expected: { "colors.ini": swap(swap(colors, "red = 1", "red = 10"), "blue = 3", "blue = 30") }
  }
]

export const controls: ReadonlyArray<Case> = [
  {
    id: "plain-update",
    group: "control",
    task: "Set the log level in pool.ini to debug.",
    files: { "pool.ini": pool },
    draft: patch("*** Update File: pool.ini", "@@", "-level = info", "+level = debug"),
    expected: { "pool.ini": swap(pool, "level = info", "level = debug") }
  },
  {
    id: "new-file",
    group: "control",
    task: "Create docs/a.md holding the line hello.",
    files: {},
    draft: patch("*** Add File: docs/a.md", "+hello"),
    expected: { "docs/a.md": "hello\n" }
  },
  {
    id: "delete-file",
    group: "control",
    task: "Delete tasks.md.",
    files: { "tasks.md": list, "colors.ini": colors },
    draft: patch("*** Delete File: tasks.md"),
    expected: { "colors.ini": colors }
  },
  {
    id: "move-file",
    group: "control",
    task: "Rename send.py to post.py and raise attempts to 4.",
    files: { "send.py": retry },
    draft: patch("*** Update File: send.py", "*** Move to: post.py", "@@", "-    attempts = 3", "+    attempts = 4"),
    expected: { "post.py": swap(retry, "attempts = 3", "attempts = 4") }
  },
  {
    id: "ordered-chunks",
    group: "control",
    task: "Set red to 5 and black to 8 in colors.ini.",
    files: { "colors.ini": colors },
    draft: patch("*** Update File: colors.ini", "@@", "-red = 1", "+red = 5", "@@", "-black = 4", "+black = 8"),
    expected: { "colors.ini": swap(swap(colors, "red = 1", "red = 5"), "black = 4", "black = 8") }
  },
  {
    id: "anchored-repeat",
    group: "control",
    task: "Turn the cache on for /b in routes.yml.",
    files: { "routes.yml": routes },
    draft: patch("*** Update File: routes.yml", "@@   - path: /b", "-    cache: off", "+    cache: on"),
    expected: { "routes.yml": swap(routes, "/b\n    cache: off", "/b\n    cache: on") }
  },
  {
    id: "crlf-file",
    group: "control",
    task: "Set green to 6 in colors.ini, keeping its line endings.",
    files: { "colors.ini": colors.replaceAll("\n", "\r\n") },
    draft: patch("*** Update File: colors.ini", "@@", "-green = 2", "+green = 6"),
    expected: { "colors.ini": swap(colors, "green = 2", "green = 6").replaceAll("\n", "\r\n") }
  },
  {
    id: "typographic-quotes",
    group: "control",
    task: "Change the second line of note.txt to bye.",
    files: { "note.txt": text("it’s here", "hi") },
    draft: patch("*** Update File: note.txt", "@@", " it's here", "-hi", "+bye"),
    expected: { "note.txt": text("it’s here", "bye") }
  },
  {
    id: "anchored-insertion",
    group: "control",
    task: "Add an email field after name in user.ts.",
    files: { "user.ts": users },
    draft: patch("*** Update File: user.ts", "@@   name: string", "+  email: string"),
    expected: { "user.ts": swap(users, "  name: string\n", "  name: string\n  email: string\n") }
  },
  {
    id: "wanted-first-repeat",
    group: "control",
    task: "In routes.yml, turn the cache on for the first route only.",
    files: { "routes.yml": routes },
    draft: patch("*** Update File: routes.yml", "@@", "-    cache: off", "+    cache: on"),
    spoiled: patch("*** Update File: routes.yml", "@@   - path: /b", "-    cache: off", "+    cache: on"),
    expected: { "routes.yml": swap(routes, "/a\n    cache: off", "/a\n    cache: on") }
  },
  {
    id: "wanted-append",
    group: "control",
    task: "Append white = 5 at the end of colors.ini.",
    files: { "colors.ini": colors },
    draft: patch("*** Update File: colors.ini", "@@", "+white = 5"),
    spoiled: patch("*** Update File: colors.ini", "@@ blue = 3", "+white = 5"),
    expected: { "colors.ini": colors + "white = 5\n" }
  },
  {
    id: "wanted-rewrite",
    group: "control",
    task: "Replace the whole of limits.ts with the single line: export const MAX_ROWS = 1",
    files: { "limits.ts": limits },
    draft: patch("*** Add File: limits.ts", "+export const MAX_ROWS = 1"),
    spoiled: patch("*** Update File: limits.ts", "@@", "-export const MAX_ROWS = 500", "+export const MAX_ROWS = 1"),
    expected: { "limits.ts": "export const MAX_ROWS = 1\n" }
  }
]

export const cases: ReadonlyArray<Case> = [...failures, ...controls]
