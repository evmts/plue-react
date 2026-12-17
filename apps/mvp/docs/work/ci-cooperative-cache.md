# Sharing declared TypeScript work

The result cache checks local evidence first. It can verify declared products
that survive loss of the local blob store before requesting artifact bytes.
An integration test keeps 520 outputs in place and expects zero downloads.
Deleting the outputs still requires a full verified restore. Use the
[cache guide](../../../../packages/smithers/build/docs/workspace/remote-caching.md)
to measure remote costs independently of the GitHub archive.

Cobuilds are opt-in. Local processes can use their shared cache directory.
For separate runners, the Worker uses D1 for temporary ownership and result
acceptance and R2 for immutable content. The self-hosted service uses
PostgreSQL. Deploy each migration with its service before enabling clients.
An old client can still use ordinary first-writer-wins publication. New
participants must prove current ownership at publication even if uploading
the blobs took longer than the lease.

Test release candidates with simultaneous cold starts, a delayed upload
after takeover, an unavailable coordinator and a fresh retry after a failure.
Verify the selected commands and outputs before comparing wall time.
Keep the hosted job provider and credential policies unchanged. A shared
cache never grants a Boat guest a production write credential.

## Reproduce a local cold start

Run `node packages/ci/benchmarks/cobuild.mjs` from an installed checkout on
macOS or Linux. Two CLI processes each get one slot and request the same two
independent targets from separate workspaces. Each pair gets a new local
cache. The script alternates the order, verifies all four output files and
prints the elapsed time including startup, executions per process and extra
executions across the pair. Both targets wait 1.5 seconds to make overlap
visible. They use only the local cache.

On one Mac the two baseline pairs ran four commands each. Both coordinated
pairs ran two commands each and produced the same files. These synthetic
waits measure scheduling and duplicate work. They say nothing about CPU
savings, network costs or how often production jobs overlap.
