# Smithers for Bazel engineers

<pre align="center">
███████╗███╗   ███╗██╗████████╗██╗  ██╗███████╗██████╗ ███████╗
██╔════╝████╗ ████║██║╚══██╔══╝██║  ██║██╔════╝██╔══██╗██╔════╝
███████╗██╔████╔██║██║   ██║   ███████║█████╗  ██████╔╝███████╗
╚════██║██║╚██╔╝██║██║   ██║   ██╔══██║██╔══╝  ██╔══██╗╚════██║
███████║██║ ╚═╝ ██║██║   ██║   ██║  ██║███████╗██║  ██║███████║
╚══════╝╚═╝     ╚═╝╚═╝   ╚═╝   ╚═╝  ╚═╝╚══════╝╚═╝  ╚═╝╚══════╝
</pre>

<p align="center"><strong>Map Bazel targets and build files to Smithers.</strong></p>

<p align="center">
  <a href="https://bazel.smithers.sh/">Bazel guide</a> ·
  <a href="../../packages/smithers/build/README.md">Build library</a> ·
  <a href="../../packages/ci/docs/getting-started/quickstart.md">CI quickstart</a>
</p>

## Overview

The guide uses familiar Bazel concepts to explain how Smithers builds a target graph from TypeScript. Compare a BUILD file with `PACKAGE.ts`, then follow a target into CI to see how the same graph drives local and automated checks.

## Quickstart

From the repository root, check the guide’s links and serve the static page locally.

```sh
node --test apps/bazel-site/links.test.mjs
python3 -m http.server 5150 --bind 127.0.0.1 --directory apps/bazel-site/site
```

Open `http://127.0.0.1:5150/` and start with **How the concepts map**. Edit [the page](site/index.html) directly. The [Worker](alchemy.run.ts) serves the files in `site/`.
