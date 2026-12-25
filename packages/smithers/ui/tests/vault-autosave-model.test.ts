import { expect, test } from "bun:test";
import { type AutosaveRevision, type AutosaveSaveResult, createAutosaveDoc } from "../src/vault/autosaveMachine";

/**
 * Finite-state check, not an unbounded proof. `step` models the autosave machine, its
 * timer, a conditional writer and another program editing the file. Production replays
 * every transition by one shortest schedule per state, so state the model does not name
 * is uncovered. Bounds: two texts, two queued callers.
 */
const REPLAY = { texts: ["a", "b"], waiters: 2, atomic: true, backdated: false };
type Bounds = typeof REPLAY;
type Disk = { content: string; mtimeMs: number };
type Call = { force: boolean; api: boolean; discard?: boolean };
const START = {
  value: "a",
  persisted: "a",
  baseline: 1,
  state: "clean",
  failure: null as string | null,
  timer: false,
  flight: null as (Call & { write?: { value: string; expected: Disk } }) | null,
  waiters: [] as Call[],
  disposed: false,
  disk: { content: "a", mtimeMs: 1 },
  clock: 1,
  lost: false,
};
type World = typeof START;

function enabled({ flight, waiters, timer, disk, disposed }: World, bounds: Bounds): string[] {
  const room = !flight || waiters.length < bounds.waiters;
  return [
    ...bounds.texts.map((text) => `edit:${text}`),
    ...(room ? ["save", "discard"] : []),
    ...(room && timer ? ["timer"] : []),
    ...(flight ? (flight.write ? ["write", "write-rejects", "write-loses-reply"] : ["read", "read-rejects"]) : []),
    ...bounds.texts.flatMap((text) => [
      `external:${text}:later`,
      ...(text === disk.content ? [] : [`external:${text}:same-tick`]),
      ...(bounds.backdated ? [`external:${text}:backdated`] : []),
    ]),
    ...(disposed ? [] : ["dispose"]),
  ];
}

function external(action: string, disk: Disk, clock: number): Disk {
  const [, content = "", when] = action.split(":");
  return { content, mtimeMs: when === "later" ? clock + 1 : when === "backdated" ? 0 : disk.mtimeMs };
}
const commits = (action: string, disk: Disk, expected: AutosaveRevision, { atomic }: Bounds) =>
  /^write(-loses-reply)?$/.test(action) &&
  (!atomic || (disk.content === expected.content && disk.mtimeMs === expected.mtimeMs));

function step(before: World, action: string, bounds: Bounds): World {
  const w = { ...before };
  const flight = w.flight;
  const emit = (state: string, failure: string | null = null) => {
    if (!w.disposed) Object.assign(w, { state, failure });
  };
  const request = (call: Call) => {
    if (!call.discard) w.timer = false;
    if (w.disposed) return;
    if (w.flight) w.waiters = [...w.waiters, call];
    else w.flight = call;
  };
  const land = () => {
    const { waiters } = w;
    const unsaved = w.state === "dirty" && !w.failure;
    Object.assign(w, { flight: null, waiters: [], timer: w.timer || (unsaved && !w.disposed) });
    for (const { discard, force, api } of waiters) {
      if (discard || unsaved || (force && w.state === "conflict")) request({ force, api });
    }
  };
  if (action.startsWith("external:")) {
    w.disk = external(action, w.disk, w.clock);
    w.clock = Math.max(w.clock, w.disk.mtimeMs);
  } else if (action.startsWith("edit:")) {
    const text = action.slice(5);
    if (w.disposed || (text === w.value && /clean|saved/.test(w.state))) return w;
    Object.assign(w, { value: text, timer: true });
    emit("dirty");
  } else if (action === "save" || action === "timer") {
    request({ force: false, api: action === "save" });
  } else if (action === "discard") {
    request({ force: true, api: true, ...(flight && { discard: true }) });
  } else if (action === "dispose") {
    Object.assign(w, { disposed: true, timer: false });
  } else if (action === "read-rejects") {
    emit("conflict", "read-failed");
    land();
  } else if (action === "read") {
    const refused = !flight!.force && w.disk.content !== w.persisted && w.disk.mtimeMs >= w.baseline;
    emit(refused ? "conflict" : "saving");
    if (refused || w.disposed) land();
    else w.flight = { ...flight!, write: { value: w.value, expected: w.disk } };
  } else {
    const { value, expected } = flight!.write!;
    const accepted = commits(action, w.disk, expected, bounds);
    if (accepted) {
      w.lost ||= !flight!.force && w.disk.content !== w.persisted;
      w.clock += 1;
      w.disk = { content: value, mtimeMs: w.clock };
    }
    if (action !== "write") {
      w.timer = false;
      emit("dirty", "write-failed");
    } else if (!accepted) emit("conflict", "conflict");
    else if (!w.disposed) {
      Object.assign(w, { persisted: value, baseline: w.clock });
      emit(w.value === value ? "saved" : "dirty");
    }
    land();
  }
  return w;
}

function identity({ baseline, disk, clock, flight, ...rest }: World): string {
  const expected = flight?.write?.expected;
  const times = [baseline, disk.mtimeMs, clock, expected?.mtimeMs ?? clock];
  const order = [...new Set(times)].sort((a, b) => a - b);
  const call = flight && [flight.force, flight.api, flight.write?.value, expected?.content];
  return JSON.stringify([rest, disk.content, call, times.map((time) => order.indexOf(time))]);
}

const holds = (w: World) =>
  !w.lost &&
  (!/clean|saved/.test(w.state) || (w.value === w.persisted && !w.failure)) &&
  (w.disposed ? !w.timer : w.state !== "dirty" || !!(w.failure || w.timer || w.flight));

type Node = { world: World; trace: string[] };
function explore(bounds: Bounds) {
  const nodes: Node[] = [{ world: START, trace: [] }];
  const seen = new Set([identity(START)]);
  for (const from of nodes) {
    for (const action of enabled(from.world, bounds)) {
      const world = step(from.world, action, bounds);
      const id = identity(world);
      if (seen.has(id)) continue;
      seen.add(id);
      const trace = [...from.trace, action];
      if (!holds(world)) return { nodes, violation: trace };
      nodes.push({ world, trace });
    }
  }
  return { nodes };
}

const visible = ({ value, state, baseline, failure, timer, flight, waiters, disk }: World) =>
  JSON.stringify({
    snapshot: [value, state, baseline, failure],
    timers: Number(timer),
    operations: flight ? [flight.write ? ["save", flight.write.value, flight.write.expected] : ["read"]] : [],
    unsettled: [...(flight ? [flight] : []), ...waiters].filter(({ api }) => api).length,
    disk,
  });

type Operation = { seen: unknown[]; resolve: (result: never) => void; reject: (cause: Error) => void };
async function replay(trace: string[], bounds: Bounds): Promise<string> {
  let { disk, clock } = START;
  let unsettled = 0;
  const timers = new Set<() => void>();
  const operations: Operation[] = [];
  const start = <Result>(...seen: unknown[]) =>
    new Promise<Result>((resolve, reject) => operations.push({ seen, resolve, reject }));
  const doc = createAutosaveDoc({
    initialValue: "a",
    initialMtimeMs: 1,
    readExternal: () => start<AutosaveRevision>("read"),
    save: (value, expected) => start<AutosaveSaveResult>("save", value, expected),
    schedule: (fire) => {
      timers.add(fire);
      return () => timers.delete(fire);
    },
  });
  const track = (call: Promise<void>) => {
    unsettled += 1;
    void call.then(() => (unsettled -= 1));
  };
  for (const action of trace) {
    if (action.startsWith("external:")) {
      disk = external(action, disk, clock);
      clock = Math.max(clock, disk.mtimeMs);
    } else if (action.startsWith("edit:")) doc.setValue(action.slice(5));
    else if (action === "save") track(doc.saveNow());
    else if (action === "discard") track(doc.discardExternal());
    else if (action === "dispose") doc.dispose();
    else if (action === "timer") {
      const [fire] = timers;
      timers.delete(fire!);
      fire!();
    } else {
      const { seen, resolve, reject } = operations.shift()!;
      const [, content, expected] = seen as [string, string, AutosaveRevision];
      const accepted = commits(action, disk, expected, bounds);
      if (accepted) disk = { content, mtimeMs: (clock += 1) };
      if (action === "read") resolve({ ...disk } as never);
      else if (action !== "write") reject(new Error(action));
      else resolve((accepted ? { mtimeMs: clock } : { status: "conflict" }) as never);
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  const { value, state, mtimeMs, failure } = doc.getSnapshot();
  return JSON.stringify({
    snapshot: [value, state, mtimeMs, failure?.code ?? null],
    timers: timers.size,
    operations: operations.map(({ seen }) => seen),
    unsettled,
    disk,
  });
}

test("autosave keeps its invariants and matches the model on every transition", async () => {
  const { nodes, violation } = explore(REPLAY);
  expect(violation).toBeUndefined();
  expect(nodes.length).toBe(24_240);
  for (const { world, trace } of nodes) {
    for (const action of enabled(world, REPLAY)) {
      const schedule = [...trace, action];
      const production = await replay(schedule, REPLAY);
      const model = visible(step(world, action, REPLAY));
      if (production !== model) throw new Error(`${schedule.join(" ")}: ${production}, not ${model}`);
    }
  }
}, 60_000);

for (const [assumption, bounds, trace] of [
  ["atomic writes", { ...REPLAY, atomic: false }, ["save", "read", "external:b:later", "write"]],
  ["monotonic timestamps", { ...REPLAY, backdated: true }, ["save", "external:b:backdated", "read", "write"]],
] as [string, Bounds, string[]][]) {
  test(`without ${assumption} an external edit is lost`, async () => {
    expect(explore(bounds).violation).toEqual(trace);
    expect(JSON.parse(await replay(trace, bounds)).disk.content).toBe("a");
  });
}
