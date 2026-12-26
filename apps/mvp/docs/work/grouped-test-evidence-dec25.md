---
title: Identify failed files in grouped test attempts
status: done
area: evidence
owner: codex-release
updated: 2026-12-25
links:
  - .smithers/flows/evidence/state/WorkspaceResults.ts
  - .smithers/flows/evidence/state/state.test.mjs
---

A grouped Vitest unit is named for its first file. Its first failing file can
be different. Use approved suite labels and a revision-bound file index to
identify the file behind a measured confinement retry.

The reader returns four distinct files at most, ordered by discarded group
duration. It omits attribution without a measured attempt or an index match.
The public reader and CLI tests cover invalid labels, mismatched packages,
duplicate files and shard ordering. The timed scenario checks the cold and
cached answers, including that the group label stays out of both.
