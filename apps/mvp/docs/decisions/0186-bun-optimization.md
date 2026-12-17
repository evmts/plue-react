# Measure warm checks during Bun onboarding

A warm build can leave most of the wait in standalone checks. Measure the
configured graph with ordinary compilers first. Prepare incremental results,
then force only the standalone checks on a warm worker. Run once more with
eligible results reusable. Record elapsed time separately from the longest
chain of dependencies so parallel tasks do not get counted twice.

A fast repeat cannot establish that a command is safe to cache. Require a
reviewed offline declaration, explicit inputs and verified prerequisites.
For the SDK compatibility scan include all workspace manifests and source
trees, even packages outside its prerequisite builds. For export validation
include the Web build, package metadata, tests and checker scripts. Keep
setup free of project execution and require explicit paths for edit probes.

Compare target labels and per-file pass and skip counts. These catch
omissions but cannot establish semantic equivalence. Preserve the existing
required workflows. Keep timing reports local and exclude command output
and environment values.
