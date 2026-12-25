# PORT-4384: one yes for a job that spans several services

An experiment on `packages/smithers/agent/integrations`. It is a prototype against loopback fakes. It touches no
real service and changes nothing in the package.

**Decision: EXPERIMENT.** Keep the package as it is. Try change sets on test accounts before making them the default.

## Who this is for

The package lets a person's agent act on outside services: fifty connectors, thirteen of which write (Jira, Airtable,
Trello, Telegram, email, SMS and others). Smithers maintainers own it. Inside the repository, the CLI, `apps/mvp` and the
CI flows use its GitHub, auth and environment parts. Nothing in the repository runs the fifty connectors yet: they reach
people through the pattern library, whose "Add to project" prompt has an agent install them in that person's project.

The product's own example is meeting follow-up. A person wants the promises from a call turned into tickets, the tracker
updated and the team told. That is nine writes in six services.

**What they cannot do today:** see the whole job before any of it is public, say yes once, and know afterwards that it
all happened exactly once.

- The host approves one exact request at a time (`Account.approve`), and the text of the team message contains ticket
  keys that exist only after the tickets do. So the person is asked nine times, and eight changes are out before the
  last question.
- A planned flow cannot help an agent here. Putting a planned ticket key into a message throws `planned_value_computed`.
- When an answer is lost, the package says `outcomeUnknown=true; do not retry blindly without checking external state`.
  It has one operation per service, so it has no way to check. The job stops half done and the person looks by hand.

## The idea: rehearse, ask once, settle

1. **Rehearse.** The agent's program runs unchanged, on the package's own bindings and catalog. Reads are real. Writes are
   written down and answered with made-up ticket keys. Where a made-up key turns up shows which change needs which, and
   what every message will say. The program then runs four more times with other values. If anything it does depends on
   a value it could not have known, it is refused here. The host can then run it live, as today.
2. **Ask once.** The person sees every change, before and after, and which ones cannot be taken back. The yes covers the
   hash of exactly that. The package's per-request approval hook stays in place and lets through only those requests.
3. **Settle** on the package's SQLite engine and `Action.once`. Check that nothing moved since the yes. Make the changes
   that can be taken back. Run the program again with the real keys, and stop if a message would differ from the approved
   one. Only then send, one message at a time. If a change fails before the messages, the earlier ones are taken back.

Each write carries a name tag fixed before the yes, so a lost answer can be looked up: a Jira label, an id chosen for
Linear, a tag on the email, an address for the SMS delivery report, or simply the value now in Airtable or Trello.
Telegram offers nothing to look up, so a lost answer there is reported as unproven and never sent again.

## Run it

Tested on Node 22.24. npm warns that one dependency asks for a newer Node; it works. Everything runs on 127.0.0.1.

```sh
cd experiments/PORT-4384
npm install --ignore-scripts --no-package-lock
npm run demo                       # the same job and the same lost answer, live and then as a change set
npm run check && npm test          # 28 tests, 2 to 4 minutes
node bench/run.ts --part trouble   # every kind of trouble, 6 seeds each
node bench/run.ts --part time      # interleaved timing
node bench/run.ts --part programs  # 14 other programs
```

The original code is the published `@smthrs/*` 1.0.0-rc.29. Its `integrations`, `harness`, `flow` and `engine` sources match `main` at
`4610240e6f75b58872a18c1364435d0aa4c5c5d7` file for file, and the package is the same at `ea8a0516828f7d6bb1c6c16da00ff01c0d0f6b08`.

## What was compared

| | What it is |
| --- | --- |
| original | The package as published. The agent follows its error text: it waits and retries when told to, and stops at an unknown outcome. |
| improved | The best version found within today's design: every write through `Action.once` with the same name tags and lookups, engine retries, a second look at the target after each yes. Still live, still one question per write. |
| authored flow | What a developer can already write by hand for this one job: one approval in front, a check that nothing moved, parallel tickets, the improved writes underneath. |
| change set | This prototype. |

`bench/Trial.ts` judges each run only by what the fake services end up holding.

## Results

Measured on Node 22.24.0, 4 cores, one benchmark at a time on the machine. Nine kinds of trouble, six seeds each, the same
trouble for every column: 54 jobs per column.

| 54 jobs with trouble | original | improved | authored flow | change set |
| --- | --- | --- | --- | --- |
| all nine changes made | 18 | 39 | 39 | 39 |
| nothing left behind | 1 | 1 | 7 | 11 |
| **left half done** | **35** | **14** | **8** | **4** |
| overwrote someone's edit | 6 | 0 | 0 | 0 |
| changes the person must check by hand | 43 | 4 | 3 | 4 |
| repeated writes, or a wrong "done" | 0 | 0 | 0 | 0 |

| One job, nothing goes wrong | original | improved | authored flow | change set |
| --- | --- | --- | --- | --- |
| times the person is asked | 9 | 9 | 1 | 1 |
| changes already out before the last question | 8 | 8 | 0 | 0 |
| ms until the person has seen it all | 1738 [1724-1762] | 2733 [2713-2744] | 245 [245-246], a summary | 607 [597-627] |
| ms until done, if the person answers at once | 1887 [1873-1912] | 2883 [2866-2896] | 2092 [2073-2107] | 2153 [2133-2189] |

Times are medians [quartiles] of 8 interleaved rounds with 120 ms added to every request. They compare the four ways, not
real services.

| Other programs | asked, live | asked, as a change set |
| --- | --- | --- |
| 10 of 14 shapes (sub-tasks, links, replies, 21 writes, one record written twice) | 2 to 21 | 1, and the services end up holding the same things |
| 4 of 14 (sort by key, cut a key, route by ticket number, pad a table) | 2 to 5 | refused before anyone is asked |

What this says:

- **Being exact does not need a new design.** The improved package repeats nothing and settles lost answers as well as the
  change set does. The authored flow also asks once.
- **What only the change set gives** is that single question for a program an agent has just written, with the final words
  of every message in it, and a clean retreat when something fails before the messages. Its four half-done jobs are a
  refused email, and messages that were lost and could not be proven.
- **It is not faster.** With an instant answer it takes about 14% longer than the original.
- When someone edits the card or record after the yes, the change set does nothing and has to be approved again. The
  original overwrites the edit. The improved package notices, with tickets already out.
- The counts did not depend on machine load. A first run at a load of about 20 gave the same outcome in 191 of the 192 jobs
  both runs share. The other one was a mistake in the authored flow, since fixed.

## What it does not show

- **No real service was used.** The fakes model documented behaviour. From published SDK types: Linear accepts a chosen
  issue id, Jira search can lag, Twilio takes a report address, SendGrid takes custom arguments. Not verified: that
  SendGrid sends those arguments back, how Linear refuses a repeated id, how long Jira search lags, that the account may
  delete tickets, and that Telegram has no lookup.
- **Jira relies on patience.** If its search lags longer than `searchMs`, a lost answer can still make a second ticket.
  `test/controls.test.ts` shows it happening. The improved package has the same limit.
- **A small gap remains.** Airtable and Trello are read just before the write, not in the same request. An edit in that
  moment is overwritten.
- **A message can stay in doubt.** If the process dies just as a message leaves and no delivery report comes, it is
  reported as unproven and not sent again. It may never have gone out.
- **Failed messages stay failed.** Once the first message is out, a refused one is reported, not undone.
- **A program that reacts to failure** ("if Telegram fails, send an SMS") is planned as if nothing fails. The report goes
  back to the agent, which has to propose the next step.
- Seven of the thirteen write connectors are covered. The other six are refused at rehearsal. They still work live.
- The fourteen programs were written for this experiment. Their share that fits one approval says nothing about real agents.
- No person was tested. One long approval may be read less carefully than nine short ones.
- Report signatures use one HMAC scheme for the fakes, not each provider's own.

## What would change the decision

**SWITCH**, making change sets the default for connector writes in code mode, if all of these hold on test accounts:

- at least 80% of 200 or more real agent programs with two or more writes fit one approval;
- 200 or more jobs with injected lost answers and kills give no repeated write and no wrong "done";
- people catch a planted wrong change at least as often in the one view as in per-write questions.

**STAY** if fewer than 50% of programs fit, if a change set repeats a write that the improved package does not, or if
people miss more planted mistakes.

The improved writes (`baseline/Improved.ts` over `src/Once.ts`) are worth having either way: they fix the lost-answer half
of the problem without any new design.
