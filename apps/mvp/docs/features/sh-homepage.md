# Smithers homepage

[Smithers CI](https://ci.smithers.sh/) is the featured link. **Copy Prompt**
copies a read-only question for a coding agent in the visitor’s own checkout.
It asks for one example supported by repo files and a small trial, or an
explanation of why Smithers would not help. The page sends no repo data.

Focus or hover over the button to preview the question. On touch screens,
tap **Preview prompt**. Escape closes the preview. If clipboard access fails,
the page selects the text for manual copying. The static page includes the
same prompt and project links without JavaScript.

The [repo advice eval](../../../../.smithers/flows/evals/repo-prompt/README.md)
checks the clipboard prompt against 12 public workflow snapshots. It rewards
a specific improvement beyond existing caches, checks what must still run,
and accepts a reasoned decision to skip Smithers. The live run is opt-in.
