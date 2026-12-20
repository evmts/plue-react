#!/bin/bash
# Sourced by snapshot-base.sh and capture-patch.sh after validating WORK.
# The image and container own WORK/.git. Reuse only repository data, never its
# configuration (including includes/worktree config), hooks or helper settings.
# Keep the private Git directory outside the bind mount and discard it on exit.
WORK="$(cd "$WORK" && pwd -P)"
CAPTURE_GIT="$(mktemp -d /tmp/swebench-capture-git.XXXXXX)"
if [[ "$OSTYPE" == msys* ]]; then
  # Git Bash can implement ln -s by copying the directory. The snapshot
  # would then disappear with the private Git directory. Native junctions
  # share the objects and refs without requiring symlink privileges.
  # Use the private directory as cwd so cleanup never relies on MSYS
  # rewriting a /tmp argument to the right native drive and directory.
  capture_remove_private_git() {
    (
      cd "$CAPTURE_GIT" || exit 1
      MSYS2_ARG_CONV_EXCL='*' node -e '
        const fs = require("node:fs")
        for (const name of ["objects", "refs"]) {
          try { fs.unlinkSync(name) }
          catch (error) { if (error.code !== "ENOENT") throw error }
        }
      '
    ) || return 1
    rm -rf "$CAPTURE_GIT"
  }
  trap capture_remove_private_git EXIT
  capture_source="$WORK/.git"
  if command -v cygpath >/dev/null; then
    capture_source="$(cygpath -m "$capture_source")"
  fi
  (
    cd "$CAPTURE_GIT" || exit 1
    MSYS2_ARG_CONV_EXCL='*' node -e '
      const fs = require("node:fs")
      for (const name of ["objects", "refs"]) {
        fs.symlinkSync(process.argv[1] + "/" + name, name, "junction")
      }
    ' "$capture_source"
  )
else
  trap 'rm -rf "$CAPTURE_GIT"' EXIT
  ln -s "$WORK/.git/objects" "$CAPTURE_GIT/objects"
  ln -s "$WORK/.git/refs" "$CAPTURE_GIT/refs"
fi
cp "$WORK/.git/HEAD" "$CAPTURE_GIT/HEAD"
if [ -f "$WORK/.git/packed-refs" ]; then
  cp "$WORK/.git/packed-refs" "$CAPTURE_GIT/packed-refs"
fi
mkdir "$CAPTURE_GIT/info"
if [ -f "$WORK/.git/info/exclude" ]; then
  cp "$WORK/.git/info/exclude" "$CAPTURE_GIT/info/exclude"
fi

capture_git() {
  # env -i also drops GIT_CONFIG_COUNT/PARAMETERS, GIT_EXTERNAL_DIFF, index and
  # common-dir overrides, loader settings and host credentials. No filter or
  # custom diff driver definitions are loaded; .gitattributes cannot add them.
  env -i PATH="$PATH" TMPDIR="$CAPTURE_GIT" \
    GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_ATTR_NOSYSTEM=1 \
    GIT_NO_REPLACE_OBJECTS=1 GIT_NO_LAZY_FETCH=1 GIT_TERMINAL_PROMPT=0 \
    GIT_AUTHOR_NAME=swebench-rig GIT_AUTHOR_EMAIL=rig@localhost \
    GIT_COMMITTER_NAME=swebench-rig GIT_COMMITTER_EMAIL=rig@localhost \
    git --git-dir="$CAPTURE_GIT" --work-tree="$WORK" --no-pager \
      -c core.hooksPath=/dev/null -c core.fsmonitor=false \
      -c core.attributesFile=/dev/null -c core.excludesFile=/dev/null \
      -c core.fileMode=false "$@"
}
