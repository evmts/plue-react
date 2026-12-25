/** Real commands, real files, and a one-by-one run as the answer. Linux only. */
import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, test } from "node:test"
import { type CommandStep, observer, run, type RunOptions } from "../src/host.ts"
import { copyTree, freshDirectory, oneByOne, treeOf, writeFiles } from "./disk.ts"
import { random } from "./random.ts"

const sh = (id: string, script: string, more: Partial<CommandStep> = {}): CommandStep => ({
  id,
  command: ["sh", "-ec", script],
  ...more
})

/** Creates a file that is executable from the start. */
const executable = (id: string, path: string, text: string): CommandStep => ({
  id,
  command: ["node", "-e", "require('node:fs').writeFileSync(process.argv[1], process.argv[2], { mode: 0o755 })", path, text]
})

const compare = async (
  name: string,
  files: Readonly<Record<string, string>>,
  steps: ReadonlyArray<CommandStep>,
  options: Partial<RunOptions> = {}
) => {
  const scratch = freshDirectory(name)
  const workspace = join(scratch, "workspace")
  writeFiles(workspace, files)
  const untouched = treeOf(workspace)
  const report = await run(steps, { workspace, directory: join(scratch, "run"), concurrency: 4, ...options })
  report.exportTo(join(scratch, "result"))
  const answer = oneByOne(workspace, steps, scratch)
  assert.deepEqual(report.failed, answer.failed)
  assert.deepEqual(treeOf(join(scratch, "result")), answer.tree)
  assert.deepEqual(treeOf(workspace), untouched, "the workspace itself is never written")
  return { report, scratch, workspace, answer }
}

describe("real commands", { skip: !existsSync(observer) && "run `npm run build` first" }, () => {
  test("a dependency nobody declared is found, and the result is right", async () => {
    const { report } = await compare("hidden", { "in.txt": "1\n" }, [
      sh("make", "sleep 0.2; tr 1 2 < in.txt > made.txt"),
      sh("use", "if test -f made.txt; then cat made.txt > out.txt; else echo missing > out.txt; fi"),
      sh("apart", "echo x > apart.txt")
    ])
    assert.equal(report.runs.get("use"), 2)
    assert.equal(report.runs.get("apart"), 1)
    assert.deepEqual(report.graph.get("use"), ["make"])
    assert.deepEqual(report.graph.get("apart"), [])
  })

  const awkward: Record<string, readonly [Readonly<Record<string, string>>, ReadonlyArray<CommandStep>]> = {
    "a name that did not exist yet": [{ a: "1" }, [sh("make", "sleep 0.1; echo hi > late"), sh("probe", "test -e late && echo yes > r || echo no > r")]],
    "a directory listing": [{ "d/one": "1" }, [sh("add", "sleep 0.1; echo 2 > d/two"), sh("count", "ls d | wc -l > count")]],
    "a wildcard": [{ "d/one": "1\n" }, [sh("add", "sleep 0.1; echo 2 > d/two"), sh("join", "cat d/* > all")]],
    "appends to one file": [{ log: "start\n" }, ["a", "b", "c", "d"].map((name) => sh(name, `echo ${name} >> log`))],
    "a file moved away": [{ old: "1", d: "x" }, [sh("move", "sleep 0.1; mv old new"), sh("look", "ls > names; cat old > copy 2>/dev/null || echo gone > copy")]],
    "a whole directory replaced": [{ "d/one": "1", "d/two": "2" }, [
      sh("swap", "sleep 0.1; mkdir fresh; echo 3 > fresh/three; mv d gone; mv fresh d"),
      sh("list", "ls d > names")
    ]],
    "a symlink followed": [{ "real/one": "1\n" }, [
      sh("link", "sleep 0.1; ln -s real alias"),
      sh("change", "echo 2 > real/one"),
      sh("read", "cat alias/one > seen 2>/dev/null || echo none > seen")
    ]],
    "a name beneath something that was a file": [{ a: "1" }, [
      sh("swap", "sleep 0.1; mv a b; mkdir a; echo 2 > a/x"),
      sh("read", "cat a/x > seen 2>/dev/null || echo none > seen")
    ]],
    "a script made by an earlier step": [{ "tool.sh": "#!/bin/sh\necho old\n" }, [
      executable("write", "made", "#!/bin/sh\necho new\n"),
      sh("run", "./made > out 2>/dev/null || echo unavailable > out")
    ]],
    "a new directory everyone makes": [{ a: "1" }, ["a", "b", "c"].map((name) => sh(name, `mkdir -p out/deep; echo ${name} > out/deep/${name}`))],
    "a directory only one may make": [{ a: "1" }, ["a", "b"].map((name) => sh(name, `if mkdir lock 2>/dev/null; then echo ${name} > winner; fi`))],
    "the last writer wins": [{ a: "1" }, [sh("slow", "sleep 0.2; echo slow > f"), sh("fast", "echo fast > f")]],
    "an overwrite that keeps a mode": [{ a: "1" }, [executable("make", "g", "one\n"), sh("over", "echo two > g")]],
    "names with spaces, quotes, newlines and accents": [{ "sp ace/qu'ote": "1\n" }, [
      sh("make", "sleep 0.1; printf 'x' > 'new\nline'; printf 'y' > 'back\\slash'; printf 'z' > 'é'"),
      sh("read", "cat 'new\nline' 'back\\slash' 'é' \"sp ace/qu'ote\" > out 2>/dev/null || echo partial > out")
    ]],
    "a step that fails": [{ a: "1" }, [sh("ok", "echo 1 > one"), sh("bad", "echo 2 > two; exit 7"), sh("never", "echo 3 > three")]],
    "a step that only fails on a stale view": [{ a: "1" }, [sh("make", "sleep 0.2; echo 1 > need"), sh("strict", "cat need > got")]],
    "a background process left behind": [{ a: "1" }, [sh("leave", "(sleep 5; echo late > late) & echo 1 > one"), sh("next", "ls > names")]]
  }
  for (const [name, [files, steps]] of Object.entries(awkward)) {
    test(`matches a one-by-one run: ${name}`, async () => {
      await compare("awkward", files, steps)
    })
  }

  test("matches a one-by-one run: an interpreter the kernel opens by itself", async () => {
    const files = { "main.x": "#!./tool one\n" }
    const { report } = await compare("interpreter", files, [
      executable("old", "tool", "#!/bin/sh\necho old > out\n"),
      executable("script", "main", "#!./tool\n"),
      { id: "new", command: ["node", "-e", "setTimeout(() => require('node:fs').writeFileSync('tool', '#!/bin/sh\\necho new > out\\n'), 300)"] },
      sh("run", "./main")
    ])
    assert.deepEqual(report.graph.get("run"), ["new", "script"].sort().reverse())
  })

  test("matches a one-by-one run: a directory moved in one call, with a file nobody looked at", async () => {
    const move: CommandStep = { id: "move", command: ["node", "-e", "require('node:fs').renameSync('d', 'e')"] }
    for (const early of ["echo 2 > d/one", "echo 2 > d/two", "mv d/one one", "mkdir e; echo 2 > e/two"]) {
      const { report } = await compare("moved", { "d/one": "1" }, [sh("early", `sleep 0.3; ${early}`), { ...move, command: ["node", "-e", "try{require('node:fs').renameSync('d','e')}catch{}"] }])
      assert.equal(report.runs.get("move"), 2, early)
    }
    await compare("moved-alone", { "d/one": "1" }, [move])
  })

  test("matches a one-by-one run: a replacement that failed does not excuse what is read afterwards", async () => {
    const tries: Record<string, string> = {
      "a rename from nothing": "try{f.renameSync('gone','b')}catch{}",
      "an exclusive create of a file that exists": "try{f.writeFileSync('b','x',{flag:'wx'})}catch{}"
    }
    for (const [name, attempt] of Object.entries(tries)) {
      const script = `const f=require('node:fs');${attempt};const was=f.readFileSync('b','utf8');f.appendFileSync('b','seen '+was)`
      const { report } = await compare("failed", { b: "old\n" }, [sh("early", "sleep 0.4; echo new > b"), { id: "late", command: ["node", "-e", script] }])
      assert.equal(report.runs.get("late"), 2, name)
    }
  })

  test("refuses to change a hard link an earlier step made, because its other name would not follow", async () => {
    const scratch = freshDirectory("links")
    const workspace = join(scratch, "workspace")
    writeFiles(workspace, { a: "1\n" })
    const link = sh("link", "ln a b")
    for (const [index, script] of ["echo 2 >> b", "echo 2 > a"].entries()) {
      const steps = [link, sh("edit", script)]
      const running = run(steps, { workspace, directory: join(scratch, `run${index}`), concurrency: 1 })
      await assert.rejects(running, /changes [ab] in place, and that file has other hard links/)
    }
    // Within one step, and when a name is replaced instead of changed, links behave as they always do.
    await compare("links-kept", { a: "1\n" }, [sh("both", "ln a b; echo 2 >> b"), sh("read", "cat a b > c")], { concurrency: 1 })
    await compare("links-replaced", { a: "1\n" }, [link, sh("replace", "echo 2 > fresh; mv fresh b")], { concurrency: 1 })
  })

  test("work that must happen once runs once, on final history", async () => {
    const { report } = await compare("once", { a: "1" }, [
      sh("slow", "sleep 0.2; echo ready > state"),
      sh("send", "cat state > sent", { once: true }),
      sh("after", "cat sent > done", { after: ["send"] })
    ])
    assert.deepEqual([...report.runs.values()], [1, 1, 1])
  })

  test("a second run uses the first one's graph and guesses nothing wrong", async () => {
    const steps = [sh("a", "sleep 0.1; echo 1 > one"), sh("b", "cat one > two"), sh("c", "cat two > three"), sh("d", "echo 4 > four")]
    const { report, scratch, workspace } = await compare("learn", { z: "1" }, steps)
    assert.ok([...report.runs.values()].some((runs) => runs > 1))
    const again = await run(steps, { workspace, directory: join(scratch, "again"), concurrency: 4, learned: report.graph })
    assert.deepEqual([...again.runs.values()], [1, 1, 1, 1])
    assert.deepEqual(again.graph, report.graph)
  })

  test("random scripts match one-by-one runs", async () => {
    const next = random(Number(process.env.PORT_4412_SEED ?? 97))
    const file = () => next.pick(["a", "b", "d/x", "d/y", "e/x"])
    const line = (): string =>
      next.pick([
        () => `cat ${file()} >> ${file()} 2>/dev/null || true`,
        () => `echo ${next.below(100)} > ${file()} 2>/dev/null || true`,
        () => `mv ${file()} ${file()} 2>/dev/null || true`,
        () => `ls -R . > names${next.below(3)}`,
        () => `mkdir -p e; test -e ${file()} && echo seen >> e/x || true`,
        () => `cp tool ${file()} 2>/dev/null || true`,
        () => `ln -s ${next.pick(["d", "e", "a"])} ${next.pick(["way", "e"])} 2>/dev/null || true`,
        () => `cat way/x way/y > ${file()} 2>/dev/null || true`,
        () => `mv ${next.pick(["d", "e", "way"])} ${next.pick(["d", "e", "far"])} 2>/dev/null || true`,
        () => `cat far/x far/d/x >> ${file()} 2>/dev/null || true`,
        () => `sleep 0.0${next.below(6)}`
      ])()
    for (let round = 0; round < Number(process.env.PORT_4412_ROUNDS ?? 25); round++) {
      const steps = Array.from({ length: 6 }, (_, index) => sh(`s${index}`, Array.from({ length: 1 + next.below(4) }, line).join("\n")))
      await compare(`random-${round}`, { a: "a\n", "d/x": "x\n" }, [executable("tool", "tool", "#!/bin/sh\n"), ...steps])
    }
  })

  test("everything that changes a command's output was observed, for shell, node and python", async () => {
    const files = {
      "config.json": JSON.stringify({ include: "lib", missing: "opt.json" }),
      "lib/index.js": "exports.v = require('./deep/value.js')\n",
      "lib/deep/value.js": "module.exports = 41\n",
      "lib/unused.js": "never loaded\n",
      "data/one.txt": "1\n",
      "data/two.txt": "2\n",
      "main.js": "const fs=require('node:fs');const c=JSON.parse(fs.readFileSync('config.json'));" +
        "let o={};try{o=JSON.parse(fs.readFileSync(c.missing))}catch{}" +
        "fs.writeFileSync('out.txt',JSON.stringify([require('./'+c.include).v,o,fs.readdirSync('data')]))",
      "main.py": "import os,json\nopen('out.txt','w').write(json.dumps([sorted(os.listdir('data')),os.path.exists('opt.json'),open('data/one.txt').read()]))\n"
    }
    const commands = [["node", "main.js"], ["python3", "-B", "main.py"], ["sh", "-c", "cat data/*.txt opt.json > out.txt 2>/dev/null; find lib -name '*.js' | sort >> out.txt"]]
    for (const command of commands) {
      const scratch = freshDirectory("complete")
      const workspace = join(scratch, "workspace")
      writeFiles(workspace, files)
      const step: CommandStep = { id: "s", command: ["sh", "-c", '"$@" || true', "sh", ...command] }
      const report = await run([step], { workspace, directory: join(scratch, "run") })
      const reads = report.reads.get("s")!
      const produce = (name: string, change: (root: string) => void) => {
        const copy = join(scratch, name)
        copyTree(workspace, copy)
        change(copy)
        spawnSync(command[0]!, command.slice(1), { cwd: copy, stdio: "ignore" })
        return existsSync(join(copy, "out.txt")) ? readFileSync(join(copy, "out.txt"), "utf8") : "none"
      }
      const normal = produce("normal", () => {})
      let decisive = 0
      const candidates = [...Object.keys(files), "opt.json", "data/three.txt", "lib/extra.js", "node_modules/x.js"]
      candidates.forEach((path, index) => {
        const text = path.endsWith(".json") ? "{\"include\":\"lib\",\"missing\":\"opt.json\",\"z\":1}" : "module.exports = 7\n"
        const changed = produce(`change-${index}`, (root) => {
          mkdirSync(join(root, path, ".."), { recursive: true })
          writeFileSync(join(root, path), text)
        })
        if (changed === normal) return
        decisive++
        const known = Object.hasOwn(files, path)
        const seen = reads.aspects.has(path) || (!known && reads.aspects.get(path.slice(0, path.lastIndexOf("/")))?.has("names"))
        assert.ok(seen, `${command.join(" ")}: ${path} changes the output but was not observed`)
      })
      assert.ok(decisive >= 3, `${command[0]}: only ${decisive} decisive files`)
    }
  })

  test("reports writes that a private copy cannot contain", async () => {
    const elsewhere = join(freshDirectory("outside"), "leak")
    const { report } = await compare("leak", { a: "1" }, [
      sh("make", "sleep 0.2; echo 1 > made"),
      sh("leak", `if test -f made; then echo ok > r; else echo x > ${elsewhere}; fi`)
    ])
    // The attempt that wrote it was thrown away, and is reported all the same.
    assert.equal(report.runs.get("leak"), 2)
    assert.deepEqual(report.outside.get("leak"), [elsewhere])
  })

  test("an observer that is killed stops the run instead of counting as the step failing", async () => {
    const scratch = freshDirectory("killed")
    const workspace = join(scratch, "workspace")
    writeFiles(workspace, { a: "1" })
    const kill = sh("kill", "kill -9 $PPID; sleep 5")
    await assert.rejects(run([kill], { workspace, directory: join(scratch, "run") }), /kill could not be observed/)
  })

  test("a cancelled attempt leaves no process behind, whenever it is cancelled", async () => {
    const scratch = freshDirectory("cancel")
    const workspace = join(scratch, "workspace")
    writeFiles(workspace, { a: "1" })
    const directory = join(scratch, "run")
    mkdirSync(directory)
    const next = random(5)
    await Promise.all(Array.from({ length: 4 }, async (_, lane) => {
      for (let round = 0; round < 60; round++) {
        const home = join(directory, `${lane}.${round}`)
        for (const part of ["", "tmp", "tree"]) mkdirSync(join(home, part))
        const child = spawn(observer, [join(home, "log"), workspace, join(home, "tmp"), "--", "sleep", "60"], { cwd: join(home, "tree"), stdio: "ignore" })
        const closed = new Promise((settle) => child.on("close", settle))
        await new Promise((resume) => setTimeout(resume, next.next() * 12))
        child.kill("SIGKILL")
        await closed
      }
    }))
    await new Promise((resume) => setTimeout(resume, 200))
    const left = readdirSync("/proc").filter((name) => /^\d+$/.test(name)).filter((name) => {
      try {
        return readFileSync(`/proc/${name}/cmdline`, "utf8").includes(directory) || readlinkSync(`/proc/${name}/cwd`).startsWith(directory)
      } catch {
        return false
      }
    })
    for (const pid of left) process.kill(Number(pid), "SIGKILL")
    assert.equal(left.length, 0, `${left.length} of 240 left a process`)
  })

  test("refuses what it cannot run", async () => {
    const scratch = freshDirectory("refuse")
    const workspace = join(scratch, "workspace")
    writeFiles(workspace, { a: "1" })
    await assert.rejects(run([sh("a", "true")], { workspace, directory: join(workspace, "run") }), /outside the workspace/)
    const escape = sh("escape", `cat ${workspace}/a`)
    await assert.rejects(run([escape], { workspace, directory: join(scratch, "escape") }), /original workspace instead of its own copy/)
    await assert.rejects(run([sh("fifo", "mkfifo pipe")], { workspace, directory: join(scratch, "fifo") }), /not a file, directory or link/)
  })
})
