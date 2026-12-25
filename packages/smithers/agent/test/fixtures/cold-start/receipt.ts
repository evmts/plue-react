/** What one timed process reports, as `entry.ts` writes it and `launch.ts` reads it. */

/** One run of the agent, in milliseconds from the call that started it. */
export interface Run {
  /** The cells the scripted model answers with, the completing one included. */
  readonly cells: number
  readonly realms: number
  readonly realmMs: number
  readonly askedMs: ReadonlyArray<number>
  readonly settledMs: ReadonlyArray<number>
  readonly calls: ReadonlyArray<number>
  readonly prints: ReadonlyArray<string>
  readonly transitions: ReadonlyArray<string>
  readonly total: number
}

/** WebAssembly modules compiled and instantiated during one phase. */
export interface Wasm {
  readonly compile: number
  readonly instantiate: number
}

export interface Receipt {
  /** Node's own start, up to the first line of the program. */
  readonly bootMs: number
  readonly importMs: number
  readonly servicesMs: number
  /** The first run of the process: the cold cell, then the cells that follow it. */
  readonly cold: Run
  /** A second run on the same services, which opens a realm of its own. */
  readonly reused: Run
  /** Services built again in a process that has already loaded and run the code. */
  readonly rebuiltServicesMs: number
  readonly rebuilt: Run
  /** What each phase built, by the field that times it. */
  readonly wasm: {
    readonly services: Wasm
    readonly cold: Wasm
    readonly reused: Wasm
    readonly rebuiltServices: Wasm
    readonly rebuilt: Wasm
  }
  readonly rssBytes: {
    readonly boot: number
    readonly imported: number
    readonly services: number
    readonly firstCell: number
    readonly peak: number
  }
}
