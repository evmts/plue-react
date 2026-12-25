# Second-repository readiness check (pilot)

Says whether Smithers CI can replay a repository on this machine before anyone
sets it up there, and names what to fix first. It runs none of the
repository's code: it reads `smithers-ci inventory --json`, a few root files
and git metadata, and probes the machine.

```sh
node readiness.mjs <repo> --cli <path to smithers-ci.mjs>
```

It prints `ready` (exit 0) or `blocked` (exit 1) with one line and one fix per
blocker. A wrong command or an unreadable inventory exits 2. `--json` prints
the same result as data, and `--inventory FILE` reads a saved inventory.

`ready` means no covered prerequisite is missing, for the jobs a pull request
starts and the jobs they need. The covered ones are the keys of `covered` in
`readiness.mjs`. It does not mean the tests pass: a test that needs an
undeclared variable, a network host or a running service looks ready.

## Repeat the pilot

It needs Linux, git, working `bwrap`, Node 26.15.1 and an installed
`smithers-ci@1.0.0-rc.29`.

```sh
node --test readiness.test.mjs
node pilot.mjs predict <smithers-ci.mjs> <new directory>
node pilot.mjs replay  <smithers-ci.mjs> <directory>
node pilot.mjs score   <directory>
```

`predict` writes the predictions once and prints their digest, so they cannot
change after a replay. The ten repositories are synthetic and written by the
author of the check. Their score shows the harness works. It is not evidence
about real projects: that needs ten approved repositories, replayed in
disposable sandboxes with the same three commands.
