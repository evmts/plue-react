---
title: Require the coverage fixture to execute its tests
status: done
area: testing
owner: Codex release coordination
updated: 2026-12-24
links:
  - ../../../../packages/smithers/flows/test/vitestCoveragePaths.test.ts
  - ../../../../packages/smithers/flows/PACKAGE.ts
---

The nested checkout copied a package configuration without its repository
setup files. Vitest could fail during setup and still write an empty coverage
report with the expected paths. All four outer cases could then pass without
running the fixture test.

The fixture uses each package's coverage settings in isolation. It checks the
inner test count, coverage of each source file, exclusion of the nested
package and the threshold error. A second run exercises both files and must
exit successfully at full coverage. The package suites still run their normal
setup and enforce their own thresholds.

On macOS all 253 Flows tests passed in 33 files at 100% coverage on all
four measures. All four cases also passed in a temporary checkout with
only the declared configuration files and installed dependencies. Adding
a missing global setup path to that copy made all four fail because no
inner tests ran. The hosted Linux result is still pending.

The generated target index now lists all four test inputs. The Smithers
target-index check ran all 59 targets from an empty cache without failures.
