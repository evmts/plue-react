# Run Bun package scripts through the Smithers graph

Use `all` for the local build CLI and give build, lint, test and development
scripts explicit graph targets. Resolve workspace dependencies from manifests
so new members participate. Keep package manager migration guidance in a
conditional reference in the existing CI skill.

Lock the CLI in its own private Bun project. A root TypeScript override can
otherwise change which compiler API the CLI loads. Keep setup static. It
may plan edits to named workflows and root scripts, but never executes project
code. Review the files before installing the tools. Existing jobs keep their
names and gates. Project-specific transitions belong in the migration eval.
