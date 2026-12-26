import { BuildAndCheckTypeScriptPackage, WorkspaceSources } from "@smthrs/repo-targets"
/**
 * Standard package targets plus package-owned documentation generation.
 *
 * `cwd` anchors every emitted tool run in this package directory.
 */
import { Smithers } from "@smthrs/targets"

const cwd = "packages/smithers/agent/registry"
const workspaceSources = WorkspaceSources({ cwd })

const migratedFixture = Smithers.Filegroup({
  srcs: [
    Smithers.file(
      "//packages/smithers/migrate/test/fixtures/jsx-single.migrated/.smithers/flows/simple-workflow/flow.ts"
    )
  ]
})

// ExecutionSnapshot.test.ts measures the production flow's full relative-import closure.
const issueSweepSources = Smithers.Filegroup({
  cwd: ".smithers/flows",
  srcs: [
    Smithers.glob("issue-sweep/**"),
    Smithers.file("land/lock.mjs"),
    Smithers.file("coding/clip.ts")
  ]
})

const { bench, check, circular, docs, docsFiles, fmt, lib, lint, test } = BuildAndCheckTypeScriptPackage({
  cwd,
  reads: [...Object.values(workspaceSources)],
  // The VibeLang example sits in its own directory: beside examples/quickstart.ts
  // both files would emit examples/quickstart.js.
  sources: Smithers.glob("{src,examples}/**/*.{ts,vibe}"),
  examples: [{
    page: Smithers.file("docs/quickstart.md"),
    example: Smithers.file("examples/vibe/quickstart.vibe"),
    test: Smithers.file("test/quickstart.test.vibe")
  }],
  // ModuleMetadata.test.ts projects migrate's emitted module; a change to it must rerun the test.
  testData: [
    "test/fixtures/**",
    "CHANGELOG.md",
    // LintSidecars.test.ts loads the package config and both shared rule modules.
    "eslint.config.js",
    Smithers.file("//eslint.invariants.js"),
    Smithers.file("//eslint.jsdoc.js"),
    "README.md",
    "docs/**/*.md",
    // Docs.test.ts resolves every repository path quoted in the changelog.
    Smithers.file("PACKAGE.ts"),
    Smithers.file("//apps/site/scripts/sync-api-docs.mjs"),
    Smithers.file("//apps/site/src/content/docs/docs/reference/api/registry.mdx")
  ],
  // The executable-engine and authority suites start jj on throwaway repositories.
  testTools: [Smithers.Host.bin("jj")]
}).provide(migratedFixture, issueSweepSources)

const securityReview = Smithers.SecurityReview({
  cwd: "packages/smithers/agent/registry",
  include: ["src/**"],
  checks: [
    {
      id: "discovery-confinement",
      title: "Discovery never reads or registers a flow outside its source confinement root",
      threat:
        "A third-party pack author symlinks a flow directory or entry to host files and gets them registered or hashed as that pack's flows.",
      lookFor: [
        "withinRoot in Discovery.ts returning true when realPath of the candidate fails while the root resolved.",
        "A stat, readFile, or readDirectory in Discovery.visit reached before withinRoot vetted that location.",
        "A path-prefix containment test without a trailing separator, so /pack-evil passes for /pack.",
        "ModuleClosure.walk reading or hashing a closure target, by a ../ specifier or a symbolic link, that the confinement root does not contain."
      ],
      paths: ["src/Discovery.ts", "src/Pack.ts", "src/internal/ModuleClosure.ts"]
    },
    {
      id: "pack-manifest-paths",
      title: "Pack manifest flows and skills paths stay lexically and physically inside the pack root",
      threat:
        "A malicious installed pack's manifest points a source at ../../ or an absolute path and exposes host files as flows.",
      lookFor: [
        "isPackRelativePath accepting an absolute, drive-letter, backslash, or empty segment path.",
        "Pack.sources skipping the realPath check when only one side fails to resolve, letting a symlinked source escape.",
        "A local-vs-installed precedence rule that lets an installed pack shadow a local flow name."
      ],
      paths: ["src/Pack.ts"]
    },
    {
      id: "execution-integrity",
      title: "A module flow executes only the exact entry and relative-import bytes discovery measured",
      threat:
        "Anyone who can write the project tree swaps a flow or one of its sibling imports after approval and runs unapproved code with the approved plan's authority.",
      lookFor: [
        "loadModule importing before both readVerifiedBody and verifyImports succeed.",
        "ModuleClosure.specifiersOf missing an import form (export * from, dynamic import with template, require) so a sibling runs unpinned.",
        "An unpinnable closure entry (no contentDigest) that runs, other than a computed load admitted with a LoadGuard in context and the default loader.",
        "verifyImports comparing only measured entries and ignoring recorded paths that disappeared, or vice versa."
      ],
      paths: ["src/Executable.ts", "src/internal/ModuleClosure.ts", "src/internal/Body.ts"]
    },
    {
      id: "run-time-load-guard",
      title: "A flow that computes a load cannot run an unmeasured file from inside its own source root",
      threat:
        "A flow author, or anyone who can write the project tree after approval, has an approved flow load a file beside it that no approval measured, by a computed path, a .. segment, or a symbolic link.",
      lookFor: [
        "loadModule admitting a computed closure record without a LoadGuard, with a host-supplied Options.load, or on the snapshot-restore path.",
        "protect called after the entry is imported, or with a root the entry is not beneath.",
        "NodeLoadGuard deciding on the specifier, the parent URL, or the resolved URL as spelled instead of the real path of the resolved file.",
        "A containment test that a sibling directory sharing the root as a name prefix passes, or that a permit outlives the measured copy it names.",
        "ModuleClosure marking source the lexer could not finish reading as computed, which would admit a hidden static load."
      ],
      paths: ["src/Executable.ts", "src/LoadGuard.ts", "src/node/NodeLoadGuard.ts", "src/internal/ModuleClosure.ts"]
    },
    {
      id: "load-sibling-files",
      title: "The digest-named load sibling cannot clobber or delete unrelated files",
      threat:
        "A flow directory author makes the loader overwrite, follow a symlink for, or sweep away files next to the flow entry.",
      lookFor: [
        "reserveSibling writing without exclusive create, so a pre-planted symlink at the sibling name is followed.",
        "removeStaleSiblings deleting any name matching the loadSibling regex, including user files, or following symlinks.",
        "fileSpecifier producing a specifier that addresses a different file than modulePath (unescaped #, ?, %)."
      ],
      paths: ["src/Executable.ts"]
    },
    {
      id: "authority-projection",
      title: "Projected capabilities, effects, and tier never understate what a flow can do",
      threat:
        "A flow author declares or omits authority so an agent host treats an irreversible or shell-capable flow as sealed or compensable and runs it without approval.",
      lookFor: [
        "tierForCapability classifying fs:write paths with .., ~, $VAR, %VAR%, scheme, or absolute prefixes as compensable.",
        "A malformed capabilities or effects frontmatter value narrowing authority instead of widening to the conservative projection.",
        "A declared tier lower than the inferred tier that survives projectEffects.",
        "Module metadata the static reader cannot evaluate being projected as narrower than conservativeEffects."
      ],
      paths: ["src/internal/Authority.ts", "src/MarkdownFlow.ts", "src/internal/ModuleMetadata.ts"]
    },
    {
      id: "catalog-prompt-injection",
      title: "Flow names and descriptions rendered into model prompts cannot break out of their slot",
      threat:
        "A third-party skill author injects instructions or fake skill entries into the agent's available_skills catalog or rendered body prompt.",
      lookFor: [
        "Disclosure.toXml emitting a name or description without escapeXml, or listing entries whose modelInvocable is false.",
        "MarkdownFlow rendering baseDirectory, frontmatter, or body text into a prompt header without delimiting it.",
        "A frontmatter name that fails Markdown.isSkillName still used as the registry key."
      ],
      paths: ["src/Disclosure.ts", "src/MarkdownFlow.ts", "src/internal/Names.ts"]
    },
    {
      id: "registry-precedence",
      title: "A pack or project flow cannot replace a system flow or a registry descriptor after it is approved",
      threat:
        "A pack author reuses a system or project flow name, or a host caller mutates a handed-out descriptor, so an approved plan runs different code or authority than was reviewed.",
      lookFor: [
        "firstFound.fold keeping or replacing an entry on a collision with a system source instead of returning system_collision.",
        "An installed pack outranking a local pack or project source when Pack.merge or layerFromPacks orders by caller order.",
        "ownedValue leaving a nested object or array unfrozen, so a mutation outlives the WeakMap-memoized executionDigest.",
        "executionDigest omitting a field that changes what runs (body path, model, capabilities, effects, closure digests)."
      ],
      paths: ["src/Registry.ts", "src/Descriptor.ts", "src/Pack.ts"]
    },
    {
      id: "untrusted-parse-bounds",
      title: "Parsing hostile flow sources stays bounded in memory, time, and prototype safety",
      threat:
        "A malicious flow file exhausts the host's memory or CPU during a scan, or pollutes object prototypes via frontmatter.",
      lookFor: [
        "readFile of an entry or closure module before a byte ceiling is enforced on the bytes actually read.",
        "YAML parsed with a schema other than failsafe, or aliases and merge keys expanded without a limit.",
        "Frontmatter results built on a normal prototype so __proto__ or constructor keys reach consumers.",
        "A ModuleMetadata tokenizer loop or regex with super-linear behavior on crafted input."
      ],
      paths: [
        "src/Discovery.ts",
        "src/internal/Frontmatter.ts",
        "src/internal/ModuleMetadata.ts",
        "src/internal/ModuleClosure.ts"
      ]
    }
  ]
})

export const Package = Smithers.Package({
  targets: {
    bench,
    migratedFixture,
    issueSweepSources,
    check,
    circular,
    docs,
    docsFiles,
    fmt,
    lib,
    lint,
    test,
    ...securityReview,
    ...workspaceSources
  }
})
