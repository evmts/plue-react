#!/bin/sh
# Builds the static keeper. Usage: sh native/build.sh OUTPUT
set -eu
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
exec "${CC:-gcc}" -std=gnu11 -Os -Wall -Wextra -Werror -static -s \
  -ffunction-sections -fdata-sections -Wl,--gc-sections "$here/keeper.c" -o "$1"
