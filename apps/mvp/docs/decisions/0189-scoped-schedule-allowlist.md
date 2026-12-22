# 0189: Scoped schedule allowlist

Date: 2026-12-22.

`REPO_FLOWS_SCHEDULES` is a JSON array of exact trigger ids (`repo#flow#cron#timezone`, including ordinary cron commas) that may register and fire as cron schedules even when their repository is not in `REPO_FLOWS_REPOSITORIES`. Default empty: no schedule-only admission. No wildcard or pattern matching.

## Requirements

All of the following must hold for a scoped schedule trigger to register and fire:

1. `REPO_FLOWS=true` (the global flag).
2. The GitHub App is configured and installed on the repository.
3. The repository is in `REPO_FLOWS_MANUAL_REPOSITORIES`.
4. The trigger's exact id appears in `REPO_FLOWS_SCHEDULES`.
5. The trigger exists in the repository's `.smithers/factory.json` on its default branch (existing default-branch-only rules).
6. The trigger's flow entry point is present on the default branch (the same active-flow rule fully admitted repos use).

## Enforcement

- **Registration** (`triggers/Register`): when a repository is not in `REPO_FLOWS_REPOSITORIES`, it must be in `REPO_FLOWS_MANUAL_REPOSITORIES` with matching trigger ids in `REPO_FLOWS_SCHEDULES`. Only those exact ids are registered; all other rows in the manifest are skipped. Candidate rows are filtered before reading active flows. A repository with no qualifying ids is `not_allowed`.
- **Firing** (`Scheduler.Runner.start`): the runner checks the trigger id from the occurrence against both `repositories` (full admission) and scoped admission (`manualRepositories` + `schedules` + trigger id binding). The trigger id computed from the scheduled run input must equal the occurrence's trigger id. A trigger that fails any check fails `not_allowed`, even if the store still holds a stale enabled row.
- **Revocation**: removing an id from `REPO_FLOWS_SCHEDULES` (or the repo from `REPO_FLOWS_MANUAL_REPOSITORIES`) causes the next registration to return `not_allowed` early. Because registration exits before reading the store, any stale enabled row remains in the store but cannot fire: the runner independently re-checks all three conditions. Removing a trigger from the config while other scoped triggers for the same repo remain causes the removed trigger to be disabled via the existing "disable what the manifest dropped" logic.

## Restrictions

- **No secrets.** A run started through scoped admission carries `secrets: false`. Full admission (`REPO_FLOWS_REPOSITORIES`) is unchanged and still carries `secrets: true`.
- **No push, PR, manual or retry dispatch.** `REPO_FLOWS_SCHEDULES` does not grant admission to `triggers/Dispatch`, `triggers/Match`, `triggers/Start`, or manual run routes. Those paths are unmodified.
- **No widening.** An empty `REPO_FLOWS_SCHEDULES` (the default) changes no existing behavior. A fully admitted repository's schedules are unaffected by the presence or absence of its triggers in `REPO_FLOWS_SCHEDULES`.
- **Malformed ids rejected.** Entries that do not match the trigger id pattern (`owner/name#flow#cron#timezone`) are silently dropped during config parse. Only the repo portion is lowercased; flow must match `FLOW_NAME` (lowercase); timezone is preserved as-is.

## Configuration

| Variable | Format | Default | Effect |
|---|---|---|---|
| `REPO_FLOWS_SCHEDULES` | JSON array of strings | `""` (empty) | Exact trigger ids admitted for schedule-only runs |

Takes effect on deployment (decision 0088). The trigger id format is `owner/name#flow#cron#timezone`, where timezone is the IANA name or empty for the system default. Example: `["acme/widgets#dependency-updates#0 15 * * 1#UTC"]`.

## Use case

A read-only preview workflow authored in `.smithers/workflows/dependency-updates.ts` that runs on a weekly cron without granting the repository push dispatch, PR triggers, manual runs, retries, or secrets. The repository must be in `REPO_FLOWS_MANUAL_REPOSITORIES`.

## Tests

`worker/ci/Cron.test.ts` "REPO_FLOWS_SCHEDULES (decision 0189)".
`worker/ci/Dispatch.test.ts` "schedule allowlist defaults empty, rejects malformed ids, lowercases only repo (decision 0189)".
