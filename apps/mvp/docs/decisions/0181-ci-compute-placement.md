# 0181. Select CI compute in the execution host

2026-12-14

The execution host may place a reviewed CI job on Boat. Cloudflare remains the default. Placement belongs to
the host because it controls credentials, machine admission, cleanup and which public revisions may leave the
deployment. Repository plugins cannot opt themselves in.

The library catalog's [sandbox service](../../../../docs/libraries.md) already provides `CiJob.Machine`. Its
checkout action now passes the validated plan so the host can authorize the exact commands before allocating
anything. The job graph, retry policy, recorded results, GitHub checks, commands and customer billing remain
unchanged. The host retains a private machine handle across durable steps and deletes it at release or settlement.

Only a reviewed, standalone job may use this provider. A provider policy failure stops the job before checkout.
A command with an ambiguous result fails the step. Replaying a command on another provider could duplicate work.
The [operator procedure](../features/ci.md#optional-boat-compute) lists the constraints.
