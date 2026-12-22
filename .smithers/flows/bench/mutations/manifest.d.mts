/** Behavioral mutation sites shared by the runner and its Smithers source groups. */
export interface MutationSite {
  readonly id: string
  readonly package: string
  readonly source: string
  readonly original: string
  readonly replacement: string
  readonly file: string
  readonly test: string
  readonly assertion: string
}

export const mutants: ReadonlyArray<MutationSite>
export const exclusions: ReadonlyArray<{ readonly scope: string; readonly reason: string }>
