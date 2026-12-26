#!/bin/sh
# Downloads the source snapshots the history benchmarks compare (about 330 MB).
#
#     sh bench/fetch.sh <new directory> [name ...]
#
# Only source and manifests are kept. Nothing in them is ever run.
set -eu
to=$1
shift
wanted=" $* "
while read -r name repository tag; do
  [ "$wanted" = "  " ] || case "$wanted" in *" $name "*) ;; *) continue ;; esac
  mkdir -p "$to/$name"
  curl -fsSL "https://codeload.github.com/$repository/tar.gz/refs/tags/$tag" -o "$to/$name.tar.gz"
  # A pattern that matches nothing makes tar complain, and that is fine.
  tar -xzf "$to/$name.tar.gz" --strip-components=1 -C "$to/$name" --wildcards \
    '*.ts' '*.tsx' '*.mjs' '*.mts' '*.vibe' '*/package.json' 2>/dev/null || true
  echo "$name: $(find "$to/$name" -type f | wc -l) files"
done <<'LIST'
rc0 smithersai/smithers v1.0.0-rc.0
rc10 smithersai/smithers v1.0.0-rc.10
vite6 vitejs/vite v6.0.0
vite7 vitejs/vite v7.0.0
vitest3 vitest-dev/vitest v3.0.0
vitest4 vitest-dev/vitest v4.0.0
trpc10 trpc/trpc v10.45.0
trpc11 trpc/trpc v11.0.0
query4 TanStack/query v4.36.1
query5 TanStack/query v5.0.0
hono40 honojs/hono v4.0.0
hono49 honojs/hono v4.9.0
vue33 vuejs/core v3.3.0
vue35 vuejs/core v3.5.0
tse7 typescript-eslint/typescript-eslint v7.0.0
tse8 typescript-eslint/typescript-eslint v8.0.0
sb8 storybookjs/storybook v8.0.0
sb9 storybookjs/storybook v9.0.0
nuxt30 nuxt/nuxt v3.0.0
nuxt312 nuxt/nuxt v3.12.0
prisma5 prisma/prisma 5.0.0
prisma6 prisma/prisma 6.0.0
apollo30 apollographql/apollo-client v3.0.0
apollo312 apollographql/apollo-client v3.12.0
rtk1 reduxjs/redux-toolkit v1.9.0
rtk2 reduxjs/redux-toolkit v2.0.0
drizzle29 drizzle-team/drizzle-orm 0.29.0
drizzle36 drizzle-team/drizzle-orm 0.36.0
LIST
