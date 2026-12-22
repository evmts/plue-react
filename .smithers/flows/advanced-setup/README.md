# Advanced Setup

Most people can skip this workflow. Use it when you want the Smithers skill in specific local Claude Code or Codex profiles, with an optional reminder when a session starts. Ordinary setup, login and model selection stay as they are.

## Preview first

Run locally on macOS or Linux in a trusted Smithers checkout with the workspace dependencies installed and Node 26.15.1. The account running the command needs read access for preview and write access to each selected profile for installation. Use a fresh run for each operation.

```sh
pnpm exec smthrs flow start advanced-setup --data '{}' --wait --json
```

The receipt should say `completed`. Read the per-client results with the returned run ID after **each** operation. For example, if it returned `run-1`, use the following command.

```sh
pnpm exec smthrs runs output run-1 --json
```

Look for the client and account labels in the result. Use only those labels in the request. Smithers journals flow input and results, so never include login details, API keys or configuration text. Discovery checks executable availability and directory names. Log in separately with each vendor if needed.

| Target                                              | Profile directory                                                                      |
| --------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `claude`                                            | `~/.claude`                                                                            |
| `codex` or `codex-default`                          | `~/.codex`                                                                             |
| `claude-team`, `codex-dev` and other named accounts | The matching directory under `$SMITHERS_ACCOUNTS_DIR`, normally `~/.smithers/accounts` |

Use an absolute accounts directory. Keep its value the same for preview, apply, verification and removal. A named account must already exist. Profiles use the same labels as Smithers seat suffixes. Keep the exact model ID and append `@claude-team` to a compatible `claude-code:` seat or `@codex-dev` to a compatible `codex:` seat. Advanced Setup never rewrites `SMITHERS_SEATS` or switches your default login.

## Choose profiles

Replace the sample labels with your selections. Leave out `hooks` for just the skill. Close the selected clients while applying or undoing changes.

```sh
pnpm exec smthrs flow start advanced-setup --data '{"targets":["claude-team","codex-dev"],"hooks":true}' --wait --json
pnpm exec smthrs flow start advanced-setup --data '{"mode":"apply","targets":["claude-team","codex-dev"],"hooks":true}' --wait --json
pnpm exec smthrs flow start advanced-setup --data '{"mode":"verify","targets":["claude-team","codex-dev"],"hooks":true}' --wait --json
```

Review each row before applying. The skill goes in `skills/smithers/SKILL.md` under each selected directory. The optional `SessionStart` command prints a fixed reminder. [Claude Code](https://code.claude.com/docs/en/hooks) reads `settings.json` and [Codex](https://developers.openai.com/codex/hooks/) reads `hooks.json`. Start a fresh session with the desired `CLAUDE_CONFIG_DIR` or `CODEX_HOME`. Check the skill list and review the hook in `/hooks`. Codex may mark the hook untrusted. Review its exact command in `/hooks` and approve it there if desired. Verification checks the installed files and runs only the fixed reminder with synthetic input. It cannot override client trust or administrative policies.

## Repair or remove

A completed run can contain a `conflict`, `absent`, `manual`, `missing`, `unsupported` or `failed` row. Look for `verified` per profile. Run the same preview and apply again to repair a missing installation. If a file conflicts, inspect it locally and resolve the conflict before repeating. A personal or edited skill blocks changes in that profile. Restore the original installed skill before undoing it. To upgrade, repeat the preview and apply after upgrading Smithers. An unmodified older skill can be updated in place. To undo only the selected installation, use the same labels and hook option.

```sh
pnpm exec smthrs flow start advanced-setup --data '{"mode":"undo","targets":["claude-team","codex-dev"],"hooks":true}' --wait --json
```

Other clients require manual setup. MCP registration remains separate. For example, after checking for an existing server named `smithers`, use `CODEX_HOME="$HOME/.smithers/accounts/codex-dev" pnpm exec smthrs mcp add --agent codex`. See [MCP registration](../../../packages/smithers/docs/guides/wire-the-mcp-server.md) before replacing a server. Advanced Setup leaves MCP registrations alone.
