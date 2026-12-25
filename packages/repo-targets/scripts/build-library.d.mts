/** Shared module metadata for native Node-compatible CommonJS distributions. */
export declare const nodeCommonJsOptions: {
  readonly platform: "node"
  readonly target: "node22.19"
  readonly define: Readonly<Record<string, string>>
  readonly banner: { readonly js: string }
}
/** Copies every `.d.ts` under `source` to the same relative path under `destination`. */
export declare const copyInputDeclarations: (source: string, destination: string) => void
/** Copies declarations to `dist/cjs` and writes its CommonJS boundary with rebased package imports. */
export declare const copyCommonJsDeclarations: (packageRoot: string) => void
/** Whether a source tree holds a `.vibe` module, outside `node_modules` and `dist`. */
export declare const hasVibeSources: (directory: string) => boolean
/** A package whose `src` holds VibeLang sources, by manifest name and real path. */
export interface VibeSourcePackage {
  readonly name: string
  readonly root: string
}
/** The package and the linked packages it depends on, transitively, whose `src` holds `.vibe` modules. */
export declare const vibeSourcePackages: (packageRoot: string) => Array<VibeSourcePackage>
/** The compiler a package builds with: `vibelang` when VibeLang sources are in reach, else `tsc`. */
export interface PackageCompiler {
  readonly name: "tsc" | "vibelang"
  /** The compiler's Node entry point, resolved from the package. */
  readonly path: string
  /** The VibeLang source packages that selected `vibelang`; empty for `tsc`. */
  readonly sources: ReadonlyArray<VibeSourcePackage>
}
export declare const packageCompiler: (packageRoot: string) => PackageCompiler
/**
 * Rewrites each `JsonValueSchema` reference, which only the patched effect exports, to `(typeof <namespace>.Json)`.
 * Throws, naming `file`, when a reference remains.
 */
export declare const portableEffectDeclarations: (text: string, file?: string) => string
/** Runs the package compiler over `tsconfig.json` and makes its declarations portable; throws when it fails or times out. */
export declare const compilePackage: (
  packageRoot: string,
  options?: { readonly timeoutMs?: number }
) => PackageCompiler
/** Builds `dist/esm` with the package compiler and `dist/cjs` with esbuild, from the package's own toolchain. */
export declare const buildLibrary: (
  packageRoot: string,
  options?: {
    readonly esmOnly?: ReadonlyArray<string>
    readonly declarationTimeoutMs?: number
    readonly commonJsPlatform?: "neutral" | "node"
    /** Read the fresh module trees before private adapter imports are rewritten. Keep extra outputs outside dist until the build completes. */
    readonly beforeAdapterRelocation?: () => Promise<void>
  }
) => Promise<void>
export const emptyDirectory: (directory: string) => void
export declare function rewriteCommonJsCalls(text: string): string
