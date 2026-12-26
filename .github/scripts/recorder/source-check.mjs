import assert from "node:assert/strict"
import yaml from "yaml"

export const source = "lib/error.js"
export const workflow = ".github/workflows/recorder-source.yml"

// Keep the generated Node symlink and both invocations. The checkout's
// pnpm shims are shell scripts, so point Node at the JavaScript entries.
// Match only the emitted install forms, with the same release for both.
export const localInstall = (text) => {
  const install = /^npm install --prefix "\$directory" --ignore-scripts \\\n  --no-audit --no-fund @smthrs\/cli@(\S+)( smithers-ci@\1)?$/m
  return text.replace(install, (_, release, checker) => [
    'mkdir -p "$directory/node_modules/.bin"',
    'ln -s "$SMITHERS_RECORDER_CLI" "$directory/node_modules/.bin/smthrs"',
    ...(checker ? ['ln -s "$SMITHERS_RECORDER_CI" "$directory/node_modules/.bin/smithers-ci"'] : [])
  ].join("\n"))
}

// Use Commander's actual Linux/Node matrix, but a separate job so no install
// or dependency can read the changing GitHub environment on this check's behalf.
export const sourceCheck = (tests) => {
  const { strategy, steps } = yaml.parse(tests).jobs.test
  const action = (name) => steps.find((step) => step.uses?.startsWith(`actions/${name}@`)).uses
  return yaml.stringify({
    name: "Check Commander source",
    on: ["push"],
    permissions: { contents: "read" },
    jobs: {
      syntax: {
        "runs-on": "ubuntu-latest",
        strategy: { matrix: { "node-version": strategy.matrix["node-version"] } },
        steps: [
          { uses: action("checkout") },
          { uses: action("setup-node"), with: { "node-version": "${{ matrix.node-version }}" } },
          { run: `node --check ${source}` }
        ]
      }
    }
  })
}

// Read the build reporter's events, never text a command printed to stdout.
// Pin the original checks too, so selecting a leg that runs only the new job fails.
export const verifySourceCheck = (events, leg, previous) => {
  const node = leg["version-node"]
  const label = `//:recorder-source.yml-syntax-1--${node}`
  if (previous !== undefined) assert.equal(label, previous, "the source check changed between commits")
  const finished = events.trim().split("\n").map((line) => JSON.parse(line))
    .filter((event) => event.label !== undefined && event.status !== "running")
  const status = (target) => {
    const rows = finished.filter((event) => event.label === target)
    assert.equal(rows.length, 1, `expected one completion for ${target}`)
    return rows[0].status
  }
  const expected = previous === undefined ? "ran" : "hit"
  assert.equal(status(label), expected, `expected ${expected} for ${label}`)
  for (const step of ["1", "2", "3", "4-check-type-js", "4-check-type-ts", "4-check-lint", "4-check-format", "5"]) {
    const target = `//:tests.yml-test-${step}--${node}--${leg.os}`
    assert.ok(["ran", "hit"].includes(status(target)), `Commander check did not pass: ${target}`)
  }
  return label
}
