#!/usr/bin/env bash
# Research only. No credentials, host mounts or pre-existing checkouts in the
# runner. The benchmark writes and restores controlled changes to four pins.
# Stage with "bash reproduce.sh stage /absolute/empty/directory" from this
# directory after workspace dependency installation. Transfer the resulting
# tree without .git directories, then run "bash reproduce.sh measure" there.
#
# Sample environment: disposable Linux arm64 with 3 CPUs and 3 GiB RAM, Node
# 26.14, Rust 1.100.1 with Clippy, Go 1.26.0, Zig 0.15.2, Python 3.11 in a
# virtualenv, Bazel 8.5.0, git, tar, less, gcc and g++. Bazel downloads its
# toolchains. See fixtures/MODULE.bazel.in for the exact rules.
set -euo pipefail
if [[ ${1:-} == stage ]]; then
  lab="$(cd "$(dirname "$0")" && pwd)"
  dir="$(cd "$2" && pwd)"
  [[ -z "$(ls -A "$dir")" ]] || { echo "Use an empty directory" >&2; exit 1; }
  cd "$dir"
  node "$lab/prepare.mjs"
  for runner in run bazel lint history; do
    "$lab/../../node_modules/.bin/esbuild" "$lab/$runner.mjs" --bundle --platform=node \
      --format=esm --loader:.vibe=ts --outfile="$runner.mjs"
  done
  node history.mjs stage
  cp "$lab/reproduce.sh" "$lab/summary.mjs" .
  exit
fi
[[ ${1:-} == measure && "$(uname)" == Linux && ${SMITHERS_DISPOSABLE:-} == 1 ]] || {
  echo "Use measure only in a disposable Linux runner with SMITHERS_DISPOSABLE=1" >&2
  exit 1
}
[[ -f examples/.smithers-benchmark && -f history/.smithers-benchmark ]]
mkdir samples
export GOMAXPROCS=3 CARGO_BUILD_JOBS=3 CARGO_PROFILE_DEV_DEBUG=0
python -m pip install -r comparison/requirements.txt build==1.6.1 flit_core==3.12.0 ruff==0.17.7
python -m pip install --no-deps --no-build-isolation -e ./examples/click
(cd examples/itoa && cargo fetch --locked)
export CARGO_NET_OFFLINE=true
GOROOT="$(cd examples/go-cmp && go env GOROOT)"
export GOROOT PATH="$GOROOT/bin:$PATH"
(cd comparison && bazel --host_jvm_args=-Xmx600m test --jobs=3 \
  //rust:suite //cmp/internal/diff:diff_test //zig:suite //python:suite)
(cd examples && node ../run.mjs 3) > samples/proof.jsonl
(cd examples && node ../bazel.mjs) > samples/pair.jsonl
(cd examples && node ../lint.mjs) > samples/verifylint.jsonl
(cd history && node ../history.mjs) > samples/replay.jsonl
node summary.mjs
