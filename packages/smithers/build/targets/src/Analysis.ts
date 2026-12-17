/**
 * Portable dependency analysis for builds and snapshot-based clients.
 * Snapshot impact is advisory. Use complete resolver evidence for cache decisions.
 *
 * @since 1.0.0
 */

export { Closure, closure, ClosureFile, isAffectedBy, isComplete, OpenImport } from "./internal/analysis/Closure.ts"
export {
  declarationBoundary,
  type DeclarationIssue,
  type DeclarationLayer,
  type DeclarationProducer,
  isDeclarationFile,
  isSourceCodeTarget
} from "./internal/analysis/Declaration.ts"
export { countChangedLines, diffModuleSyntax, type FileSemanticDiff } from "./internal/analysis/Diff.ts"
export { CandidateTarget, TargetImpact } from "./internal/analysis/Evidence.ts"
export {
  analyzeGraphImpact,
  expandGlobBraces,
  type GraphInput,
  type GraphTargetNode,
  matchesGlob,
  type ParsedUnitLabel,
  parseTargetGraph,
  parseUnitLabel,
  type TargetGraph,
  type TargetGraphSignal
} from "./internal/analysis/Graph.ts"
export { isAnalyzableCodeFile } from "./internal/analysis/Lexer.ts"
export {
  compareText,
  CONFIG_FILE_PATTERN,
  extensionOfPath,
  isDocsExtension,
  isDocsFile,
  matchesPattern,
  projectOfLabel,
  TEST_PATH_PATTERN
} from "./internal/analysis/Paths.ts"
export {
  type ResolvedImportEdge,
  type ResolvedModuleEdges,
  resolveImportSpecifier,
  resolveModuleEdges,
  type WorkspacePackageEntry
} from "./internal/analysis/Resolution.ts"
export {
  analyzeSnapshotImpact,
  analyzeSnapshotImpact as impact,
  type LiveDependencyCacheStats,
  type LiveDependencyCacheStatus,
  type SnapshotDependencyCache,
  type SnapshotImpactResult,
  type SnapshotInput
} from "./internal/analysis/Snapshot.ts"
export {
  analyzeModuleSyntax,
  type ModuleDependencySyntax,
  type ModuleSyntax,
  type SyntaxExport,
  type SyntaxImport
} from "./internal/analysis/Syntax.ts"
