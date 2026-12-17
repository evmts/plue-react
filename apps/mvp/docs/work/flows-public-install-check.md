---
title: Keep public Flows installation guides pinned during release cuts
status: done
area: sdk
owner: Codex (Flows quickstart packaging)
updated: 2026-12-17
links: [flows-quickstart-release-pins.md, ../../../../.smithers/flows/release/set-release-version.mjs]
---

Check the public guides against the website's verified CLI install version.
The release cut updates the package README and candidate sources. The public
guides stay on the published version until the install instructions change.

The Flows tarball stages every current first-party install command at its
candidate version. An archive test checks 29 package pins across nine pages.
Public npm and pnpm quickstart commands must agree before staging. A release
cut leaves all seven guides that use published pins unchanged.

The version check passed for RC24 while public guides stayed on RC23. The
cut, version and consumer suites passed 72 tests. The package suite passed
71 tests after accounting for both examples on the troubleshooting page.
All eight API baseline tests passed.
