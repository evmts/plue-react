# PORT-4386: a model call that outlives its connection

`@smthrs/model` (`packages/smithers/agent/model`), maintained by Smithers and published on npm. Base
`acec81215b2a1be500df52761fa7aa74246e30af`; the package is identical at `ea8a0516828f`. 543 files outside it import it:
the agent, the harness, the model host, the CLI, the TUI and `apps/mvp`, where the agent runs in the browser and every
model call goes through `ModelProxy`. Its end users are developers who call `model.stream(request)` and the people
watching the answer.

## The job

"I asked once. Give me the answer once, whatever happens to my link, my tab or the host."

Today a call belongs to its connection:

- `ModelProxy.serve`: "A client that goes away interrupts the model call."
- `ModelStep`: a call cut off mid-flight "is made again when the execution resumes". Text shown so far is thrown away,
  and the tokens are paid for again. `docs/guides/durable-model-call.md` says so in its table.
- A dead socket looks like a thinking model. The idle bound is 300 s, and at `xhigh` and `max` there is none, because a
  300 s bound once cut off a model that was only thinking (`defaultModelIdleMs`).

So the longest, most expensive answers are the least likely to arrive. With `x` cuts expected during one answer, each
try succeeds with probability `e^-x`:

| cuts expected per answer | for a 10 minute answer, a cut every | tokens paid / needed, asking until it works | no answer after six tries |
| --- | --- | --- | --- |
| 0.1 | 100 min | 1.05 | 0% |
| 0.5 | 20 min | 1.30 | 0.4% |
| 1 | 10 min | 1.72 | 6% |
| 2 | 5 min | 3.19 | 42% |

## Three designs

1. **`today`**: `ModelProxy.serve`, `ModelProxy.makeClient`, and six tries.
2. **`shared`** (`src/shared.ts`), the best improvement on the current stack: the same wire. The host keeps the call and
   its events in memory; the client asks again and skips what it has, checking each event.
3. **`log`**, the different approach: a call is an append-only file, not a connection.
   - `src/CallHost.ts` writes the handler's NDJSON to one file per call. Callers read it from a byte offset, so any
     number can attach, leave and return, and a restarted host carries on.
   - `src/resumable.ts` is an `HttpClient` for the caller. The host says every second that the link is up, on a line the
     caller removes, so 5 s of silence is a dead link and a thinking model is not.
   - `src/taped.ts` is an `HttpClient` for the host. It tapes the provider's frames and, where the provider allows it
     (OpenAI Responses: `background`, then `starting_after`), rejoins the same answer after a cut or a restart.
   - `src/Body.ts` is the one mechanism under both.

`Route`, `RequestExecutor`, `ModelProxy.serve` and `ModelProxy.makeClient` run unmodified in all three. The log is never
rewritten. If an answer can't be continued exactly, the log says `retry`, which `ModelEvent.settledMessage` already
reads as "start over", so two answers are never spliced. Stopping the stream still stops the provider. A call nobody
reads stops after 2 minutes. Old callers and old hosts work with new ones as they do today.

## Run it

Node 26.15.1 or later. `SMITHERS_BASE` is an installed checkout; leave it out when this directory sits in one.

```sh
cd experiments/PORT-4386
export SMITHERS_BASE=/path/to/smithers
node --import ./register.mjs bench/demo.ts           # 20 s
node --import ./register.mjs --test 'test/*.test.ts' # 45 s
node test/seeded-faults.mjs                          # 3 min: plants 7 bugs in memory; each must fail its test
node --import ./register.mjs bench/run.ts            # 5 min; or one of: cuts deaths silence overhead
node --import ./register.mjs bench/cpu.ts            # 1 min
```

No model or provider is called. `bench/provider.ts` speaks the wire shapes of Anthropic Messages and OpenAI Responses,
and answers every call with different, numbered tokens, so a lost, repeated or spliced token shows in the text.

## Measured

Node 26.15.1, Xeon at 2.10 GHz, 4 cores, no GPU, shared with other jobs (load 4 to 11), 2026-12-25. Medians, with the
range where it matters. All traffic is loopback TCP; links and hosts are really cut and killed.

**Demo.** Three cuts in a 6 s answer. For `log` the host is killed too.

| design | seconds | restarts on screen | provider calls | tokens paid for 600 |
| --- | --- | --- | --- | --- |
| `today` | 11.2 | 3 | 4 | 1044 |
| `log` | 6.1 | 0 | 1 | 600 |

**Cut links.** 16 answers of 4 s for each cell, the same cut times for every design. `today` waits 150 ms before it asks
again, not its real 1 to 16 s, which favors it. Theory is `1 - (1 - e^-x)^6`.

| cuts expected | whole answers: `today` (theory) | `shared` | `log` | provider calls: `today` | `shared`, `log` | KiB down: `shared` | `log` |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 0 | 16 (16.0) | 16 | 16 | 1.00 | 1.00 | 45 | 45 |
| 0.5 | 16 (15.9) | 16 | 16 | 1.56 | 1.00 | 45 | 45 |
| 1 | 15 (15.0) | 16 | 16 | 2.44 | 1.00 | 61 | 46 |
| 2 | 10 (9.3) | 16 | 16 | 4.63 | 1.00 | 90 | 46 |
| 4 | 1 (1.7) | 16 | 16 | 5.25 | 1.00 | 122 | 46 |
| 8 | 0 (0.0) | 16 | 16 | 5.00 | 1.00 | 148 | 47 |

At 2 expected cuts `today` took 9.9 s (4.1 to 13.8) and paid 2.12 times the tokens; `log` took 4.2 s (4.1 to 4.2).

**SIGKILL halfway** through a 3 s answer, 5 runs each, `today` with its real waits. Every run ended in a whole answer.

| killed | provider | tokens paid / needed: `today` | `shared` | `log` | restarts shown | seconds |
| --- | --- | --- | --- | --- | --- | --- |
| caller | both | 1.53 | 1.00 | 1.00 | 0, 0, 0 | 3.1, 1.5, 1.5 |
| host | OpenAI shape | 1.50 | 1.51 | **1.00** | 2, 1, **0** | 7.7, 9.2, 8.1 |
| host | Anthropic shape | 1.51 | 1.51 | 1.52 | 2, 1, 1 | 7.9, 7.2, 8.8 |

After a killed host the log is no faster than `today`: what it saves is the second call and the restart on screen, and
only where the provider can be rejoined.

**A link that goes silent** without closing: after 20 s `today` and `shared` were still waiting. `log` noticed after
5.0 s and finished the 3 s answer at 6.6 s with one provider call.

**No faults: the original wins.** CPU time of provider, host and caller together:

| design | µs per token, 12 rounds | over `today` in the same round |
| --- | --- | --- |
| `today` | 124 (92 to 165) | |
| `shared` | 130 (117 to 146) | +12 |
| `log` | 182 (151 to 201) | +60 |

With 32 answers at once at 50 tokens a second, `log` added 3.6 ms per token over `today` in the same round (median of 9;
-2 to 421, so this machine was too busy for a finer claim), and host CPU per token was 347 against 260 µs. Flat out it
moved 6.8 tokens a millisecond against 10.5. No model writes that fast.

**Correctness.** 20 tests. Without faults, all ten recorded Anthropic and OpenAI streams of the package read exactly as
they do today, the two cut-off ones included. The caller's link is cut at every byte of the answer (about 4,800 cuts),
and the provider's at every byte after the response id. A host is restarted from every pair of places its two files can
stop, each with a torn last record. The negative controls are another person's call, a reused id with another question,
a forged host id, a mute provider, an old caller, an old host, and an oracle that must reject lost, repeated and spliced
tokens. All 7 planted bugs are caught.

## Limits

- No live provider was called. That OpenAI rejoins as its public SDK describes (`starting_after`, `background`,
  `cancel`) is UNMEASURED.
- Rejoining needs `store: true`: the provider keeps the answer. The package sends `store: false` today, so an account
  that forbids retention can't use it.
- Anthropic Messages has no rejoin. A killed host, or a cut between host and provider, still costs a second call there.
- The log is a local file. A Cloudflare host needs the same log in a Durable Object: unbuilt, UNMEASURED.
- `shared` was measured in one host process. A caller who comes back to another machine or isolate finds nothing there
  and pays again: UNMEASURED.
- How often calls are cut in the field is UNMEASURED. The cut rates above are chosen, and time is compressed: answers
  last 3 to 6 s here, not minutes.
- The log survives a killed process, not a power cut (no `fsync`). Nothing deletes old logs, which hold answers.
- After a restart `prepare` and `onEnd` run again for the same call, so a budget would reserve twice.
- One reader pressing stop stops the call for every reader. A host shut down gracefully also stops its calls.
- A production version belongs behind the durable step: `CallId` is its step key and attempt.

## Decision

**EXPERIMENT.** Cuts and dead callers alone don't justify the log: `shared` already turns them into one whole answer for
one provider call. Only the log also survives a killed host without a second call, notices a dead link, and sends just
the rest after a cut. That is worth most on a hosted endpoint that redeploys. But it rests on a provider's rejoin that
has not been tried live, and on cut rates nobody has measured.

Run it behind a flag on the hosted model endpoint for 14 days:

- **SWITCH** if today at least 1% of model steps ask the provider again (`agent_model_step_redispatches`, plus attempts
  retried for `transport`), the log brings that under 0.1%, at least 999 of 1,000 forced cuts of live background
  responses rejoin with no token lost or repeated, and host CPU per token stays under 1.5 times today's (1.33 here).
- **Ship `shared` instead** if killed hosts and silent links cause under 10% of those repeats.
- **STAY** if under 0.2% of steps ask again.
