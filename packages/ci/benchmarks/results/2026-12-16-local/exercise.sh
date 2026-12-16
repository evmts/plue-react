#!/usr/bin/env bash
# Run a packed Smithers CI executable on two four-commit Linux fixtures.
# Pass its absolute path as the first argument and an empty output folder as the second.
set -euo pipefail
cli=${1:?absolute path to smithers-ci}
mkdir -p "${2:?output directory}"
out=$(cd "$2" && pwd)
bwrap --ro-bind / / true
for task in short compute; do
  mkdir "$out/$task"
  cd "$out/$task"
  git init --quiet -b main
  git config user.email fixture@example.invalid
  git config user.name Fixture
  mkdir -p .github/workflows
  echo ok > input.txt
  echo example > README.md
  cmd="grep -q '^ok' input.txt"
  if [ "$task" = compute ]; then
    cmd="node test.cjs"
    cat > test.cjs <<'JS'
const fs = require("node:fs")
const assert = require("node:assert/strict")
const { gzipSync, gunzipSync } = require("node:zlib")
const input = fs.readFileSync("input.txt", "utf8")
assert.match(input, /^ok/)
const data = Buffer.from(input.repeat(1024 * 256))
for (let i = 0; i < 600; i++) assert.deepEqual(gunzipSync(gzipSync(data)), data)
JS
  fi
  cat > .github/workflows/ci.yml <<YAML
name: CI
on: [push]
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: $cmd
YAML
  for action in initial docs input docs-again; do
    case "$action" in
      docs) echo docs >> README.md ;;
      input) echo ok2 > input.txt ;;
      docs-again) echo again >> README.md ;;
    esac
    git add README.md input.txt .github
    if [ -e test.cjs ]; then git add test.cjs; fi
    git commit --quiet -m "$action"
  done
  "$cli" inventory --json > "$out/$task-inventory.json"
  "$cli" --commits 3 --json > "$out/$task-report.json"
  test -z "$(git status --porcelain)"
  node - "$out/$task-report.json" <<'JS'
const r = require(process.argv[2])
const a = require("node:assert/strict")
a.equal(r.commits.length, 3)
a.equal(r.mismatches, 0)
a.equal(r.flaky, 0)
a.equal(r.speedupCommits, 3)
a.deepEqual(r.commits.map(c=>c.normal.counts.hit), [1, 0, 1])
a.deepEqual(r.commits.map(c=>c.normal.counts.ran), [0, 1, 0])
for (const c of r.commits) {
  a.deepEqual(c.jobs, {replayed:1, total:1})
  a.equal(c.baseline.ok && c.normal.ok,true)
  a.deepEqual(c.mismatches,[])
}
console.log(r.repository, r.comparison)
JS
done

