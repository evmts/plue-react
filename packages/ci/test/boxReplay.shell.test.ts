import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"

// Everything the box writes, including /home/runner, belongs to this case. The
// provisioning doubles represent apt, the release install, and the remote repo.
const shell = join(import.meta.dirname, "../scripts/box-replay.sh")
const available = process.platform === "linux" &&
  spawnSync("bwrap", ["--unshare-all", "--ro-bind", "/", "/", "--", "true"]).status === 0

const provision = String.raw`
# Simulate a runner correcting its wall clock backwards during a measurement.
date() {
  if [[ "$stage" == "ready" && "$1" == +%s* ]]; then
    if [[ -e "/home/runner/$1" ]]; then echo 1
    else touch "/home/runner/$1"; echo 1000; fi
  else /bin/date "$@"; fi
}
chown() { [[ "$stage" != "ownership" && ( "$stage" != "packs owner" || "$1" != "-R" ) ]]; }
chmod() { [[ "$stage" != "permissions" ]]; }
mkdir() {
  [[ "$stage" != "output" && ( "$stage" != "install dir" || "$1" != "-p" ) ]] && /bin/mkdir "$@"
}
cp() { [[ "$stage" != "packs" ]] && /bin/cp "$@"; }
command() {
  if [[ "$1" == "-v" ]]; then
    [[ ( "$stage" != "update" && "$stage" != "apt" && "$stage" != "install tools" ) || "$2" != bwrap ]] &&
      [[ "$stage" != "no strace" || "$2" != strace ]]
  else builtin command "$@"; fi
}
apt-get() { echo "apt output"; [[ "$stage" != "$1" && ( "$stage" != "apt" || "$1" != install ) ]]; }
useradd() {
  if [[ "$stage" == "unwritable setup log" ]]; then /bin/mkdir out/setup.log; fi
  [[ "$stage" != user ]]
}
runuser() {
  shift 9
  case "$1" in
    bwrap) echo "jail output"; [[ "$stage" != jail ]] ;;
    node)
      shift
      node "$@" || return 1
      if [[ "$stage" == "missing install directory" ]]; then mv /home/runner/inst /home/runner/moved; fi ;;
    npm) echo "npm output"; [[ "$stage" != npm ]] ;;
    git)
      case "$2" in
        clone) echo "clone output"; [[ "$stage" != clone ]] && { [[ "$stage" == "missing checkout" ]] || /bin/mkdir /home/runner/repo; } ;;
        symbolic-ref) [[ "$stage" == "no default branch" ]] || echo origin/trunk ;;
        checkout) echo "checkout output"; [[ "$stage" != checkout ]] ;;
        rev-parse) echo abcdef012345 ;;
      esac ;;
    env)
      echo '{"commits":[]}'
      echo replay-output >&2
      case "$stage" in
        "missing report") ;;
        "linked report") ln -s /dev/null /home/runner/report.html ;;
        *) echo report > /home/runner/report.html ;;
      esac
      [[ "$stage" != mismatch ]] ;;
    */smithers-ci)
      if [[ "$2" == inventory ]]; then
        if [[ "$stage" == "native" ]]; then echo '{"unsupported":[{"feature":"smithers-build","detail":"WORKSPACE.ts"}]}'
        else echo '{}'; fi
        return 0
      fi
      if [[ $# == 4 && "$2" == apply && "$3" == --check && "$4" == --json ]]; then
        [[ "$stage" == "native" || "$stage" == "other refusal" ]] && return 3
        [[ "$stage" == "bad preview" ]] && { echo '{}'; return 1; }
        echo '{"targetMap":{"targets":[{"label":"unit"}]},"notReplayed":[]}'
        [[ "$stage" == "preview failure" ]] && return 2
        return 1
      fi
      echo apply-output
      /bin/mkdir -p .smithers/ci
      echo notes > .smithers/ci/NOT-REPRODUCED.txt
      [[ "$stage" != "apply failure" ]] ;;
    sh)
      shift; /bin/sh "$@" ;;
    *) return 99 ;;
  esac
}
`

it.skipIf(!available)("exercises box provisioning, replay receipts, and both apply outcomes", () => {
  const cases: ReadonlyArray<readonly [string, number]> = [
    ["ownership", 4],
    ["permissions", 4],
    ["output", 4],
    ["update", 4],
    ["apt", 4],
    ["user", 4],
    ["jail", 4],
    ["unwritable setup log", 4],
    ["packs", 4],
    ["install dir", 4],
    ["packs owner", 4],
    ["manifest", 4],
    ["npm", 4],
    ["missing install directory", 4],
    ["clone", 3],
    ["missing checkout", 3],
    ["checkout", 3],
    ["native", 0],
    ["other refusal", 4],
    ["preview failure", 4],
    ["bad preview", 4],
    ["mismatch", 1],
    ["apply failure", 0],
    ["missing report", 0],
    ["linked report", 0],
    ["install tools", 0],
    ["no strace", 0],
    ["no default branch", 0],
    ["ready", 0]
  ]
  for (const [stage, status] of cases) {
    const root = mkdtempSync(join(tmpdir(), "box-shell-"))
    try {
      mkdirSync(join(root, "packs"))
      writeFileSync(
        join(root, "packs", "manifest.json"),
        stage === "manifest" ? "invalid" : JSON.stringify([
          { name: "smithers-ci", filename: "ci.tgz" },
          { name: "fixture-dependency", filename: "dep.tgz" }
        ])
      )
      const small = stage === "install tools"
      const source = readFileSync(shell, "utf8")
      writeFileSync(
        join(root, "box.sh"),
        small ? source.replace("log_limit=$((64 * 1024 * 1024))", "log_limit=7") : source
      )
      writeFileSync(join(root, "setup"), provision)
      const seen = spawnSync("bwrap", [
        "--unshare-all",
        "--ro-bind",
        "/",
        "/",
        "--dev",
        "/dev",
        "--proc",
        "/proc",
        "--tmpfs",
        "/home",
        "--dir",
        "/home/runner",
        // Both the install and the replay log copier need Node after the host home is hidden.
        "--dir",
        "/home/bin",
        "--ro-bind",
        process.execPath,
        "/home/bin/node",
        "--setenv",
        "PATH",
        "/home/bin:/usr/bin:/bin",
        "--bind",
        root,
        root,
        "--chdir",
        root,
        "--setenv",
        "BASH_ENV",
        join(root, "setup"),
        "--unsetenv",
        "NODE_OPTIONS",
        "--setenv",
        "stage",
        stage,
        "--",
        "/bin/bash",
        "./box.sh",
        "https://example.invalid/repo",
        "123abcd",
        "2"
      ], { encoding: "utf8" })
      expect(seen.status, stage + " " + seen.stderr + seen.stdout).toBe(status)
      if (stage === "unwritable setup log") {
        expect(seen.stdout).toContain("the replay jail could not start for runner")
        expect(existsSync(join(root, "out", "exit"))).toBe(false)
      }
      if (stage === "preview failure" || stage === "bad preview" || stage === "other refusal") {
        expect(existsSync(join(root, "out", "replay.json"))).toBe(false)
      }
      if (status >= 3) continue
      const out = join(root, "out")
      const times = readFileSync(join(out, "box.txt"), "utf8")
      const native = stage === "native"
      if (!native) expect(times).toContain("graph_targets 1 excluded 0")
      expect(times).toMatch(/install_ms \d+ checkout_ms \d+ plan_ms \d+ manual_targets /)
      expect(times).toContain("manual_targets " + String(native))
      expect(times).toMatch(/through_replay_ms \d+/)
      expect(readFileSync(join(out, "wall-seconds"), "utf8").trim()).toMatch(/^\d+$/)
      expect(readFileSync(join(out, "exit"), "utf8").trim(), stage).toBe(String(status))
      expect(readFileSync(join(out, "replay.json"), "utf8").trim()).toBe("{\"commits\":[]}")
      expect(seen.stderr, stage).toContain("replay-output\n")
      expect(readFileSync(join(out, "replay.log"), "utf8")).toBe(
        small ? "replay-" : native ? "replay-output\n" : "replay-output\napply-output\n"
      )
      if (small) {
        expect(readFileSync(join(out, "setup.log"), "utf8")).toBe("apt out")
        expect(readFileSync(join(out, "install.log"), "utf8")).toBe("npm out")
        expect(readFileSync(join(out, "clone.log"), "utf8")).toBe("clone o")
      }
      expect(existsSync(join(out, "report.html.txt"))).toBe(stage !== "missing report" && stage !== "linked report")
      expect(existsSync(join(out, "NOT-REPRODUCED.txt"))).toBe(!native && stage !== "apply failure")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }
})
