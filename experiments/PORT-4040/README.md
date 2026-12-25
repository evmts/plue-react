# PORT-4040: steps that notice their own code changing

**Experiment. Nothing in the repository uses it.**

A reusable Smithers step carries an `implementationVersion` a person writes by hand. Change the
step's code, or anything it calls, without bumping it and the next run returns the old result.
[Reuse a recorded result](../../packages/smithers/flows/flow/docs/guides/reuse-a-recorded-result.md)
says so: "The runtime does not fingerprint code or detect edits under an unchanged version."

Here a step has no version. While it runs, a loader records which project functions ran. Later the
step is reused only while each of those functions, and every declaration they name, reads the same.
The engine is the published one, unchanged: the result of that check goes into `idempotencyKey`.

```ts
const trace = make({ file: ".flows/code-traces.log" })
const MakePlan = trace.action("fix/MakePlan", { payload, success, fileBoundary }, makePlan)
```

## Run it

```bash
npm install
npm run demo          # 3 steps run
npm run demo          # none run
# change a word in demo/app/lib/text.ts `plural`
npm run demo          # only fix/WriteReport runs, and it says which function changed
npm test && npm run check
```

Needs Node 22.19 or later. Benchmarks take a Smithers checkout and an empty directory:

```bash
node bench/scenarios.mjs <dir>
node bench/sweep.mjs <checkout> <dir> 220 1
SABOTAGE=1 node bench/sweep.mjs <checkout> <dir> 60 1
node bench/releases.mjs <dir> rc24=<checkout> rc25=<checkout> ...
node bench/cost.mjs <checkout> <dir> 7
```

## When it cannot be sure

It falls back to a digest of the whole program, or runs the step every time. That happens for a
service built outside the step, a variable a factory captured earlier, module state another step may
have changed, a module it cannot read (CommonJS, `.vibe`), and code chosen at run time.

## Known gaps

- State written through an alias (`const b = a; b.push(x)`) or inside a nested object is not seen as
  a write. `test/trace.test.ts` keeps this as a `todo`.
- Packages count by name and version. Editing `node_modules` in place is not noticed.
- Environment variables, clocks, the network and files are still yours to declare, as today.
- Steps that overlap in one process record each other's functions, so they can run needlessly.
