/** The types of `launcher.mjs`, for the tests that import it. */

export declare const buildOnlyVerbs: ReadonlySet<string>
export declare const unifiedOnlyFlags: ReadonlySet<string>
export declare const unifiedOnlyPrefixes: ReadonlyArray<string>

export interface RuntimeCapabilities {
  readonly versions?: Readonly<Record<string, string | undefined>> | undefined
  readonly registerHooks?: unknown
}

export declare const isFastBuildCommand: (
  args: ReadonlyArray<string>,
  capabilities?: RuntimeCapabilities
) => boolean

export declare const isBundleLoadFallbackError: (cause: unknown, bundleUrl: string) => boolean

export type RuntimeMode =
  | "version"
  | "build-bundle"
  | "full-bundle"
  | "built-fast"
  | "built"
  | "source-fast"
  | "source"

export interface RuntimeSelectionInput extends RuntimeCapabilities {
  readonly args: ReadonlyArray<string>
  readonly checkout: boolean
  readonly nodeSupported: boolean
  readonly hasBuildBundle: boolean
  readonly hasFullBundle: boolean
  readonly hasBuiltEntry: boolean
  readonly hasBundleOrigin: boolean
  readonly env?: Readonly<Record<string, string | undefined>> | undefined
}

export declare const selectRuntime: (input: RuntimeSelectionInput) => RuntimeMode
