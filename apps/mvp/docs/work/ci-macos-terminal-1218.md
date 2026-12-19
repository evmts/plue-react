---
title: Provision the terminal renderer on macOS CI
status: done
area: ci
owner: codex-release
updated: 2026-12-18
links:
  - packages/smithers/build/targets/src/GithubCiGen.ts
  - packages/smithers/build/targets/test/GithubCiGen.test.ts
---

The macOS package suite stopped in global setup when it could not find
FFmpeg. The renderer uses drawtext, so these jobs install Homebrew's
[full formula](https://formulae.brew.sh/formula/ffmpeg-full). It is keg-only.
The setup checks both binaries and adds their directory to the path of
subsequent steps.

Only the two macOS package jobs declaring FFmpeg get the additional setup.
The generator tests cover matrix and single runners and an unrelated tool
request. Local checks exercised both generated scripts using a simulated
Homebrew prefix and real binaries. A fresh hosted job must still verify the
installation and terminal rendering.
