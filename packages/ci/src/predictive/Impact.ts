/**
 * Compatibility exports for the portable snapshot analyzer.
 *
 * @since 1.0.0
 */

export {
  analyzeGraphImpact,
  analyzeModuleSyntax,
  analyzeSnapshotImpact,
  countChangedLines,
  diffModuleSyntax,
  expandGlobBraces,
  type FileSemanticDiff,
  type GraphInput,
  type GraphTargetNode,
  isAnalyzableCodeFile,
  type LiveDependencyCacheStats,
  type LiveDependencyCacheStatus,
  matchesGlob,
  type ModuleDependencySyntax,
  type ModuleSyntax,
  type ParsedUnitLabel,
  parseTargetGraph,
  parseUnitLabel,
  type ResolvedImportEdge,
  type ResolvedModuleEdges,
  resolveImportSpecifier,
  resolveModuleEdges,
  type SnapshotDependencyCache,
  type SnapshotImpactResult,
  type SnapshotInput,
  type SyntaxExport,
  type SyntaxImport,
  type TargetGraph,
  type TargetGraphSignal,
  type WorkspacePackageEntry
} from "@smthrs/targets/Analysis"
