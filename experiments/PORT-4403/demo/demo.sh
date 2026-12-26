#!/bin/sh
# One customer, one charge, two builds. Usage: sh demo/demo.sh <empty directory>
# Every line is its own process on the package's real SQLite engine.
set -u
here=$(cd "$(dirname "$0")" && pwd)
dir=${1:?give an empty directory for the databases}
run() {
  mode=$1; shift
  echo "\$ $mode $1 $3"
  node --no-warnings "$here/process.ts" "$mode" "$1" "$2" "$dir/$mode.sqlite" "$dir/$mode.log" "$3" "${4:-}"
  echo "  exit $?"
}
echo "== today"
run today v1 1 start
run today v2 2 approve
echo "calls:"; sed 's/^/  /' "$dir/today.log"
echo
echo "== upgrade"
run upgrade v1 1 start
run upgrade dearer 2 check
run upgrade v2 2 check
run upgrade v2 2 approve
echo "calls:"; sed 's/^/  /' "$dir/upgrade.log"
