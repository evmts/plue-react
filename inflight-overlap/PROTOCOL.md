# Protocol

Everything above "Added after results" was fixed before any overlap was computed.

**Question.** Would letting a check join an identical check that is still
running save material compute beyond a finished-result cache?

**Data.** Anonymous GitLab.com public API. GitHub Actions metadata was not
reachable from the pilot environment. Candidates came from the public
TypeScript project list by stars, plus a short list of known active projects.
A project qualifies when TypeScript is its largest language and its pipeline
list is public. The five with the most `push` + `merge_request_event`
pipelines created in the window were taken.

**Window.** Pipelines created 2026-12-07T00:00Z to 2026-12-21T00:00Z (14 days),
every status, including cancelled and failed, with retried jobs.

**Check.** A build job that started. Jobs whose name or stage matches
`EXCLUDE` in `simulate.py` (deploy, release, publish, review apps and similar
side effects) are not checks and leave every total. Jobs matching `UNSHAREABLE`
read commit messages, history or the merge request, which the match key cannot
see. They count in every total and are never matched. Both patterns were set
from job names and durations, before any overlap was computed.

**Match key.** Project, stage, job name, and every root tree entry (path, mode,
object ID) of the commit the job ran on. Equal keys mean equal repository
contents, whichever branch or commit they came from.

**Policies**, replayed on observed start times and durations:

1. `none`: every job runs as observed.
2. `cache`: a job is free if a successful run of its key finished at or before
   its start. Failures and cancellations are not cached.
3. `join`: as `cache`, and a job arriving while its key is running waits for
   that run. The run survives its owner's cancellation while anyone still waits,
   and stops when nobody does. If it fails, each waiter still present reruns.

A cancelled job's demand ends at its observed finish. When a cancelled owner has
waiters, the run takes the first uncancelled waiter's duration, or the time
already spent if that is longer. Coordination is free, which favours joining.

**Metric.** Active check time is the sum of simulated job seconds.
Saving = (cache - join) / cache.

**Match test.** 50 joined pairs drawn uniformly with seed 43 from all
projects. A pair is correct only if both public logs show the same image digest
and the same command sequence, and both jobs reached the same result. For a
pair with a cancelled job the shorter command sequence must be a prefix of the
other and there is no result to compare. A missing log counts as not correct.

**Decision.** Go if the saving is at least 10% in at least 3 of 5 projects and
at least 49 of 50 sampled pairs are correct. Otherwise kill.

**Sensitivity, not used for the decision.** `sha`: commit equality only.
`nodocs`: ignores root Markdown, licence and `docs` entries. `share_failures`:
failures are cached and shared too. `name_only`: ignores inputs entirely, an
invalid ceiling on what any better key could join.

## Added after results

None of this changes the decision numbers.

- `name_only` is not a ceiling as claimed above: a looser key also gives the
  cache more hits. `same_name_overlap_ceiling` replaces it. It is the duration of
  jobs, left after the cache, that began while a same-named job was running.
- The strict match test also fails pairs whose logs are cut to their last 512 KB,
  omit the image digest, or differ only in GitLab's own runner setup. `verdict` in
  `matches.json` separates those from real contradictions. The decision still
  uses `strict`.
