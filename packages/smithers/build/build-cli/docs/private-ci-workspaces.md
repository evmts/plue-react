# Private CI workspaces

Without a supported recorder, every target that requests observed reads runs without caching. With a recorder, the build first checks for a valid record from the same recorder. If recording failed recently and no record matches, the target runs without tracing or storing a result during the cooldown.

The build rejects records with a missing or incompatible seal. The seal identifies the recorder and marks a completed recording. It provides no cryptographic signature, so use trusted cache stores. Losing a recorder partway through execution can fail a run.

## How do I try the filesystem backend?

Set `SMTHRS_SFS_BIN` to a compatible local `sfs` executable and run `sfs doctor --json` first. The modes below apply to build targets with a named machine. The default remains the normal checkout. A cache hit may finish without provisioning a machine.

| `SMTHRS_SFS`   | Behavior when a machine is needed                                                       |
| -------------- | --------------------------------------------------------------------------------------- |
| Unset or `off` | Use the normal checkout.                                                                |
| `auto`         | Try a private view. Use native checkout or an isolated copy if mounting is unavailable. |
| `required`     | Fail if the view cannot be prepared.                                                    |
| `shadow`       | Try a view and compare its observed paths with the kernel recorder where available.     |

Linux uses FUSE. macOS uses loopback NFS where available. Stock macOS can deny that mount. In that case an automatic run still works with a native checkout. Windows is outside this experiment. No system permission changes are necessary for the fallback.

Git workspaces stage the fresh file set once, preserving ignored-file exclusions, before importing a base. Local import reads the base up front. Private views share its contents and keep their own writes. The first import can cost more than copying a small checkout. Measure cold preparation, checks and teardown separately on your repository.

The optional journal reports accesses in the view. Host libraries, network traffic and the environment can be invisible to it. Kernel caches may also hide repeated accesses. A shadow match cannot authorize a cache hit. A private workspace separates writes and still needs a separate process sandbox for untrusted commands.
