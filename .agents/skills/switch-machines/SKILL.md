---
name: switch-machines
description: "Transfer a paused Codex chat and uncommitted edits between trusted Macs on request. Use for switch machines or continue this on my other Mac."
---

# switch-machines

Transfer a paused Codex chat session and all uncommitted text edits between trusted Macs.

## Install

```sh
mkdir -p ~/.codex/skills/switch-machines
cp SKILL.md flow.json switch_machines.py ~/.codex/skills/switch-machines/
```

Restart Codex or trigger skill discovery. The CLI is invoked directly from the skill directory:

```sh
python3 ~/.codex/skills/switch-machines/switch_machines.py <command> ...
```

## Prerequisites

- Python 3.9+, Git, OpenAI Codex CLI (`codex app-server` JSON-RPC) on both Macs
- SSH access between machines for manual `scp` bundle transfer
- Matching Git worktree on destination at the same branch and exact HEAD commit
- Smithers `~/s/<project>/<branch>` layout recommended; the actual `git branch --show-current` is used even when the folder path is flattened
- The Codex session being transferred must be a separate paused chat, not the one running this tool
- Use exact `hostname` output for `--to`, not SSH aliases or display names

## Usage

### Export (source machine)

Pause the target Codex session. Create a private output directory outside the worktree:

```sh
mkdir -p -m 700 ~/private/switch-bundles   # on both hosts
python3 switch_machines.py export \
  --path ~/s/myproject/feature \
  --thread-id <THREAD_ID> \
  --to <DEST_HOSTNAME> \
  --output ~/private/switch-bundles \
  --reviewed
```

The worktree is frozen via cooperative lock. The bundle is a single JSON file at 0600 permissions.

### Review before transfer

```sh
python3 switch_machines.py review <bundle-path>
```

Displays all patches, untracked file contents, and chat history in full. Review is not limited to the tool's reported output — open the bundle JSON directly to inspect anything the tool does not print. Only transfer after reviewing.

`show` prints chat only.

### Transfer

```sh
scp <bundle-path> <DEST_HOST>:~/private/switch-bundles/
```

### Apply (destination machine)

```sh
python3 switch_machines.py apply <bundle-path> \
  --path ~/s/myproject/feature
```

`cd` to the worktree before resuming:

```sh
cd ~/s/myproject/feature
codex resume <NEW_THREAD_ID>
```

Injected history is invisible to native Codex scrollback. Use `show` or `review` on the receipt to read the transcript. Verify model recall after resuming — it persists in the model but operator confirmation is required. Preserve any explicit model version or effort pins from the original session; the CLI does not select or verify model — stop on unverified pins.

### Return to source

On the destination, pause Codex and export back with `--parent`:

```sh
python3 switch_machines.py export \
  --path ~/s/myproject/feature \
  --thread-id <THREAD_ID> \
  --to <SOURCE_HOSTNAME> \
  --output ~/private/switch-bundles \
  --reviewed \
  --parent <ORIGINAL_BUNDLE_ID>
```

The `--thread-id` must match the applied thread. The `--to` must match the original source host (exact `hostname` output). Parent chat history is prepended to preserve continuity.

Transfer and apply on source. The tool verifies frozen state, reverses original patches, then applies new state.

### Status / Unlock

```sh
python3 switch_machines.py status --path ~/s/myproject/feature
python3 switch_machines.py unlock --path ~/s/myproject/feature
```

`unlock` only removes the cooperative lock file. It does not reverse any applied patches or remove untracked files. Inspect `git status` and receipts before unlocking to understand what state remains.

## Recovery

- **Receipt**: Each apply writes `receipt-<id>.json` under `$(git rev-parse --absolute-git-dir)/switch-machines` recording the bundle ID, thread ID, host, timestamp, and status. Use receipts to identify what was applied.
- **Stuck lock**: `unlock` removes the cooperative lock. Inspect `git status` and the receipts for this worktree before proceeding.
- **Failed apply**: A pending receipt is preserved recording what was attempted. No automatic cleanup is performed. Never run a blanket reverse after partial failure — inspect actual state first.
- **Retry**: Re-running `apply` with the same bundle returns the existing thread ID without reapplying, only when the apply lock is still active.
- **Manual rollback**: Reverse patches from the receipt: `git apply -R < unstaged-patch`, then `git update-index --refresh && git apply --index -R < staged-patch`. Remove specific untracked files listed in the receipt only after confirming their content matches. Never use wildcard deletion.
- **Return conflict**: If frozen source was modified while away, return apply refuses. Preserve a separate copy of the changed files, restore the original frozen state (`git stash` or manual revert to match the export receipt), apply the return bundle, then merge your preserved edits manually. Do not unlock until the return is fully applied.

## Safety

- Rejects (does not skip) binary files, symlinks, symlink ancestors, executable untracked, sensitive filenames, detected secrets in patches/chat/untracked, CR/CRLF content, `.git` paths (case-insensitive), absolute paths, submodules, merge conflicts, and mode 120000/160000 changes
- Secret detection is pattern-based and best-effort; it does not guarantee catching all secrets — review bundles manually
- Tools and system items in chat are excluded (not transferred), not rejected; non-text user content items (images, etc.) are refused
- No `git clean`, `git reset`, `git checkout`, or `--force`
- `--output` is required and validated to be outside the worktree
- Bundles use mode 0600. The state directory is `$(git rev-parse --absolute-git-dir)/switch-machines`, including in linked worktrees.
- `fcntl.flock` per git directory prevents concurrent operations
- Pending lock and receipt persisted before any mutation
- Untracked files are never removed without first confirming content matches the bundle
- Post-apply state verified against bundle before finalizing
- No automatic network operations

## Limitations

- Text files only; commit binary changes first
- Chat is text-only user/assistant turns; non-text user items are refused, tools/system are excluded
- Injected history is invisible to `thread/read` and native scrollback
- Model recall must be verified by the operator
- Both machines must be at the same HEAD commit
- Locks are cooperative; verify the other session is actually paused
- Only vetted text is transferred; review before sending
- No automatic conflict resolution on return

## Upgrade

Replace `switch_machines.py` on both machines. Bundle version is checked on apply. Existing v1 receipts are preserved.

## Cleanup

Use `status` to check for active transfers. Remove specific bundle and receipt files by name after confirming they are no longer needed.
