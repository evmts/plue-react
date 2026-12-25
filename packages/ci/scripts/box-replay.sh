#!/bin/bash
# box-replay.sh <repository URL> <commit> <commits> [replay flags]: the half of box-replay.mjs that runs in the box,
# in the upload, beside packs/ (the release tarballs). It installs them, clones the repository, replays it as a user
# without privileges, and leaves the results in out/.
set -u
url=$1 commit=$2 commits=$3; shift 3
out=$PWD/out
chown root:root . && chmod go-w . && mkdir -m 755 "$out" || exit 4
say() { echo "[box $(date -u +%T)] $*"; }
{ echo "cpus $(nproc)"; free -b | sed -n 2p; df -B1 / | tail -1; uname -r; } > "$out/box.txt" 2>&1
cat "$out/box.txt"
# Drain every byte even after a log is full, so a noisy command keeps its own exit status.
log_limit=$((64 * 1024 * 1024))
append_log() {
  local file="$out/$1" kept=0
  if [ -f "$file" ]; then kept=$(wc -c < "$file"); fi
  if (( kept < log_limit )); then
    head -c "$((log_limit - kept))" >> "$file" || return 1
  fi
  cat > /dev/null
}
# The container can stream stderr over a socket. Inherit it instead of reopening /dev/stderr.
replay_log() {
  node -e 'process.stdin.pipe(process.stderr); process.stdin.pipe(process.stdout)' | append_log replay.log
}
logged() (
  set -o pipefail
  local file=$1
  shift
  "$@" 2>&1 | append_log "$file"
)
install_tools() {
  apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq bubblewrap strace
}
if ! command -v bwrap >/dev/null || ! command -v strace >/dev/null; then
  logged setup.log install_tools || {
    say "could not install the replay jail and recorder"; exit 4;
  }
fi
useradd -m -s /bin/bash runner || exit 4
run() { runuser -u runner -- env -i HOME=/home/runner USER=runner LANG=C.UTF-8 PATH=/usr/local/bin:/usr/bin:/bin "$@"; }
logged setup.log run bwrap --ro-bind / / --dev /dev --proc /proc --unshare-all -- true || {
  say "the replay jail could not start for runner"; exit 4;
}
cp -r packs /home/runner/packs && mkdir -p /home/runner/inst && chown -R runner: /home/runner/packs /home/runner/inst || exit 4
run node -e '
const fs = require("fs"), packs = JSON.parse(fs.readFileSync("/home/runner/packs/manifest.json", "utf8"))
const spec = (entry) => "file:/home/runner/packs/" + entry.filename
const ci = packs.find((entry) => entry.name === "smithers-ci")
const overrides = Object.fromEntries(packs.filter((entry) => entry !== ci).map((entry) => [entry.name, spec(entry)]))
fs.writeFileSync("/home/runner/inst/package.json", JSON.stringify({ private: true, dependencies: { "smithers-ci": spec(ci) }, overrides }))' || exit 4
# Linux reports uptime in hundredths of a second. Wall clock adjustments
# must not change elapsed times or make a phase appear to take negative time.
now_ms() {
  local seconds hundredths
  IFS='. ' read -r seconds hundredths _ < /proc/uptime || return 1
  echo "$((10#$seconds * 1000 + 10#$hundredths * 10))"
}
begin=$(now_ms) || exit 4
(cd /home/runner/inst && logged install.log run npm install --no-audit --no-fund) || { say "npm install failed"; exit 4; }
installed=$(now_ms) || exit 4
logged clone.log run git clone -q --filter=blob:none --no-checkout "$url" /home/runner/repo || { say "clone failed"; exit 3; }
cd /home/runner/repo || exit 3
branch=$(run git symbolic-ref --short refs/remotes/origin/HEAD 2>/dev/null); branch=${branch#origin/}
logged clone.log run git checkout -q -B "${branch:-main}" "$commit" || { say "no commit $commit"; exit 3; }
checked=$(now_ms) || exit 4
# Inspect generated targets before spending time on history. A nonzero check can
# mean the generated files have yet to be written. Require a valid preview too.
# Explicit target lists run an existing workspace, for which apply is unrelated.
manual=false
for flag in "$@"; do
  if [[ "$flag" == --targets || "$flag" == --targets=* ]]; then manual=true; fi
done
if ! "$manual"; then
  run /home/runner/inst/node_modules/.bin/smithers-ci apply --check --json 2> >(append_log setup.log) |
    run node -e '
      const text = require("fs").readFileSync(0, "utf8")
      if (!text) process.exit(1)
      const plan = JSON.parse(text)
      const targets = plan.targetMap.targets
      if (!Array.isArray(targets) || !targets.length || !Array.isArray(plan.notReplayed)) process.exit(1)
      console.log("graph_targets", new Set(targets.map(t => t.label)).size, "excluded", plan.notReplayed.length)
    ' >> "$out/box.txt"
  preview=("${PIPESTATUS[@]}")
  if (( preview[0] == 3 )); then
    # A hand-written workspace also refuses apply when targets are inferred.
    # An unrelated refusal must never be mistaken for a native workspace.
    run /home/runner/inst/node_modules/.bin/smithers-ci inventory --json 2> >(append_log setup.log) |
      run node -e '
        const data = JSON.parse(require("fs").readFileSync(0, "utf8"))
        if (!data.unsupported?.some(row => row.feature === "smithers-build" && row.detail)) process.exit(1)
      '
    inventory=("${PIPESTATUS[@]}")
    if (( inventory[0] != 0 || inventory[1] != 0 )); then
      say "could not confirm a native workspace"; exit 4
    fi
    manual=true
  elif (( preview[0] > 1 || preview[1] != 0 )); then
    say "could not inspect generated checks"; exit 4
  fi
fi
ready=$(now_ms) || exit 4
echo "install_ms $((installed-begin)) checkout_ms $((checked-installed)) plan_ms $((ready-checked)) manual_targets $manual" >> "$out/box.txt"
say "replay of ${branch:-main} at $(run git rev-parse --short=12 HEAD), --commits $commits $*"
start=$(now_ms) || exit 4
run env SMITHERS_CI_REQUIRE_JAIL=1 /home/runner/inst/node_modules/.bin/smithers-ci replay --commits "$commits" --json --out /home/runner/report.html "$@" \
  > "$out/replay.json" 2> >(replay_log)
code=$?
wait "$!"
finished=$(now_ms) || exit 4
echo "$code" > "$out/exit"
echo "$(((finished - start) / 1000))" > "$out/wall-seconds"
echo "through_replay_ms $((finished - begin))" >> "$out/box.txt"
say "replay exit $code after $(cat "$out/wall-seconds") s"
# Only runner opens files produced by the repository. The parent owns all result names.
copy_result() {
  run sh -c 'test -f "$1" && ! test -L "$1" && cat -- "$1"' sh "$1" > "$out/$2" || rm -f "$out/$2"
}
copy_result /home/runner/report.html report.html.txt
if ! "$manual"; then
  run /home/runner/inst/node_modules/.bin/smithers-ci apply 2>&1 | append_log replay.log
  if [ "${PIPESTATUS[0]}" -eq 0 ]; then
    copy_result .smithers/ci/NOT-REPRODUCED.txt NOT-REPRODUCED.txt
  fi
fi
say "results:"; ls -la "$out"
exit "$code"
