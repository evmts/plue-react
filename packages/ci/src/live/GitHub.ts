/**
 * Optional GitHub Actions reporting for a completed local check.
 *
 * @since 1.0.0
 */

import { appendFile } from "node:fs/promises"

type Summary = {
  readonly ok: boolean
  readonly revision: string
  readonly elapsedMs: number
  readonly firstFailureMs?: number
  readonly results: ReadonlyArray<{ readonly label: string; readonly status: string }>
}
type Environment = Readonly<Record<string, string | undefined>>
const sha = /^[0-9a-f]{40}$/

// Never echo a command, log, repo-controlled label or an unrecognized status to a public thread.
const render = ({ ok, revision, elapsedMs, results, firstFailureMs }: Summary): string => {
  const count = (status: string) => results.filter((row) => row.status === status).length
  const ran = count("ran")
  const reused = count("hit")
  const failed = count("failed")
  const incomplete = results.length - ran - reused - failed
  const verdict = !ok || failed
    ? "Failed"
    : incomplete
    ? "Incomplete"
    : results.length
    ? "Passed"
    : "No checks selected"
  const elapsed = Number.isFinite(elapsedMs) && elapsedMs >= 0 ? ` · ${(elapsedMs / 1000).toFixed(1)}s` : ""
  const commit = sha.test(revision) ? ` · \`${revision.slice(0, 12)}\`` : ""
  return [
    `### Smithers CI · ${verdict}${commit}${elapsed}`,
    "",
    "| Ran and passed | Reused | Failed | Incomplete |",
    "| ---: | ---: | ---: | ---: |",
    `| ${ran} | ${reused} | ${failed} | ${incomplete} |`,
    ...(failed && firstFailureMs !== undefined && firstFailureMs >= 0 && firstFailureMs <= elapsedMs
      ? ["", `First failure after ${(firstFailureMs / 1000).toFixed(1)}s. Open the job log for the retry command.`]
      : [])
  ].join("\n")
}

/**
 * Write the job summary even without comment permissions. Only an explicit
 * GitHub Actions bot token permits a comment on a current same-repo PR.
 * Reporting failures must never replace the actual check's exit status.
 *
 * @category reporting
 * @since 1.0.0
 */
export async function publish(summary: Summary, env: Environment): Promise<void> {
  const markdown = render(summary)
  if (env.GITHUB_STEP_SUMMARY) {
    try {
      await appendFile(env.GITHUB_STEP_SUMMARY, `\n${markdown}\n`)
    } catch {
      process.stderr.write("Smithers CI could not append the job summary. See the terminal report.\n")
    }
  }

  const token = env.SMITHERS_PR_TOKEN?.trim()
  const repository = env.GITHUB_REPOSITORY
  const number = /^refs\/pull\/([1-9][0-9]{0,9})\/merge$/.exec(env.GITHUB_REF ?? "")?.[1]
  const eventSha = env.GITHUB_SHA
  if (
    !token || env.GITHUB_EVENT_NAME !== "pull_request" || !repository || !number || !eventSha ||
    !sha.test(eventSha) || !sha.test(summary.revision)
  ) return
  try {
    const { updateComment } = await import("./Comment.vibe")
    await updateComment({
      repository,
      number,
      eventSha,
      revision: summary.revision,
      markdown,
      token,
      runId: env.GITHUB_RUN_ID
    })
  } catch {
    // Even exception messages can contain provider data. Leave the full check result in the job summary.
    process.stderr.write("Smithers CI could not update the pull request comment. See the job summary.\n")
  }
}
